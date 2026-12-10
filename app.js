const { createClient } = window.supabase;
const config = window.APP_CONFIG || {};
const configured = config.SUPABASE_URL && config.SUPABASE_ANON_KEY &&
  !config.SUPABASE_URL.includes('PASTE_') && !config.SUPABASE_ANON_KEY.includes('PASTE_');

const $ = (id) => document.getElementById(id);
const ui = {
  setup: $('setup-screen'), game: $('game-screen'), setupMessage: $('setup-message'), gameMessage: $('game-message'),
  name: $('player-name'), room: $('room-code'), consent: $('location-consent'),
  create: $('create-button'), join: $('join-button'), seekerCount: $('seeker-count'), duration: $('duration-hours'), reveal: $('reveal-window'),
  roomDisplay: $('room-code-display'), copyRoom: $('copy-room-button'), title: $('game-title'), status: $('status-chip'), role: $('role-chip'),
  timer: $('game-timer'), stateLabel: $('game-state-label'), visibility: $('visibility-message'), roster: $('players-list'), count: $('player-count'),
  hostControls: $('host-controls'), seekerSelectionStatus: $('seeker-selection-status'), draw: $('draw-boundary-button'), boundaryLabel: $('boundary-label'), start: $('start-button'),
  shrinkSize: $('shrink-size'), shrinkSizeLabel: $('shrink-size-label'), shrinkStart: $('shrink-start-button'), shrinkStatus: $('shrink-status'), shrinkToast: $('shrink-toast'), shrinkToastText: $('shrink-toast-text'), shrinkToastClose: $('shrink-toast-close'),
  runningControls: $('running-controls'), pause: $('pause-button'), resume: $('resume-button'), end: $('end-button'), leave: $('leave-button'),
  mapCaption: $('map-caption'), gpsStatus: $('gps-status'), modal: $('modal-backdrop'), modalText: $('modal-text'),
  countdown: $('boundary-countdown'), modalClose: $('modal-close-button')
};

let supabase = null;
let sessionPromise = null;
let currentRoom = null;
let currentState = null;
let map = null;
let markerLayer = null;
let boundaryLayer = null;
let localMarker = null;
let drawnItems = null;
let lastBoundaryJson = '';
let pollTimer = null;
let locationTimer = null;
let countdownTimer = null;
let watchId = null;
let currentPosition = null;
let lastLocationSentAt = 0;
let lastOutside = false;
let lastBoundaryNotice = 0;
let remainingAtLastFetch = null;
let fetchedAt = 0;
let notificationPermissionAsked = false;
let soundContext = null;
let lastVisiblePulse = false;
let lastShrinkStartedAt = null;
let shrinkStateInitialized = false;
let shrinkAnimationFrame = null;
let shrinkToastTimer = null;

function showMessage(target, message, isError = false) {
  target.textContent = message || '';
  target.style.color = isError ? '#ff8790' : '';
}

function friendlyError(error) {
  const message = error?.message || String(error || 'Something went wrong.');
  if (/Invalid API key|Project not specified/i.test(message)) return 'Your Supabase settings in config.js are not filled in correctly.';
  if (/anonymous.*disabled|anonymous sign-ins/i.test(message)) return 'Enable Anonymous Sign-Ins in your Supabase Authentication settings.';
  if (/permission denied|not allowed/i.test(message)) return 'The database setup is incomplete. Run the full schema.sql file in Supabase SQL Editor.';
  return message;
}

async function ensureSignedIn() {
  if (!configured) throw new Error('First add your Supabase project URL and public anon/publishable key in config.js.');
  if (!supabase) supabase = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      if (!sessionData.session) {
        const { error } = await supabase.auth.signInAnonymously();
        if (error) throw error;
      }
    })();
  }
  return sessionPromise;
}

async function rpc(name, args) {
  await ensureSignedIn();
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

function validateName() {
  const name = ui.name.value.trim();
  if (name.length < 2 || name.length > 20) throw new Error('Your name must be 2–20 characters long.');
  return name;
}

function requireConsent() {
  if (!ui.consent.checked) throw new Error('Please agree to share your live location with the players who are allowed to see it.');
  if (!navigator.geolocation) throw new Error('This browser does not support GPS location.');
}

function getLocationOnce() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => resolve(position),
      (error) => {
        const messages = {
          1: 'Location permission was denied. Allow location access in your browser settings to play.',
          2: 'Your location could not be found. Try again outside or near a window.',
          3: 'Getting your location timed out. Try again.'
        };
        reject(new Error(messages[error.code] || 'Could not get your location.'));
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 18000 }
    );
  });
}

async function prepareToJoin() {
  requireConsent();
  await ensureSignedIn();
  const position = await getLocationOnce();
  currentPosition = position;
  return position;
}

async function withBusy(button, label, action) {
  const old = button.innerHTML;
  button.disabled = true;
  button.textContent = label;
  try { await action(); }
  catch (error) { showMessage(ui.setupMessage, friendlyError(error), true); }
  finally { button.disabled = false; button.innerHTML = old; }
}

ui.create.addEventListener('click', () => withBusy(ui.create, 'CREATING…', async () => {
  showMessage(ui.setupMessage, '');
  await prepareToJoin();
  const name = validateName();
  const result = await rpc('hs_create_game', {
    p_display_name: name,
    p_seeker_count: Number(ui.seekerCount.value),
    p_duration_minutes: Number(ui.duration.value),
    p_visibility_interval_minutes: 10,
    p_visibility_window_seconds: Number(ui.reveal.value)
  });
  await enterGame(result.room_code);
}));

ui.join.addEventListener('click', () => withBusy(ui.join, 'JOINING…', async () => {
  showMessage(ui.setupMessage, '');
  await prepareToJoin();
  const name = validateName();
  const code = ui.room.value.trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(code)) throw new Error('Enter the 8-character room code.');
  const result = await rpc('hs_join_game', { p_room_code: code, p_display_name: name });
  await enterGame(result.room_code);
}));

async function enterGame(roomCode) {
  currentRoom = roomCode;
  ui.setup.classList.add('hidden');
  ui.game.classList.remove('hidden');
  ui.roomDisplay.textContent = roomCode;
  ui.title.textContent = 'Hide & Seek';
  showMessage(ui.gameMessage, 'Connecting to the game…');
  await initializeMap();
  startLocationWatch();
  await refreshGameState();
  clearInterval(pollTimer);
  clearInterval(locationTimer);
  clearInterval(countdownTimer);
  pollTimer = setInterval(() => refreshGameState().catch((e) => showMessage(ui.gameMessage, friendlyError(e), true)), 4500);
  locationTimer = setInterval(sendLocation, 6000);
  countdownTimer = setInterval(updateLocalCountdown, 1000);
  requestNotifications();
}

function initializeMap() {
  if (map) {
    setTimeout(() => map.invalidateSize(), 100);
    return Promise.resolve();
  }
  const center = currentPosition
    ? [currentPosition.coords.latitude, currentPosition.coords.longitude]
    : [60.1699, 24.9384];
  map = L.map('map', { zoomControl: true, preferCanvas: true }).setView(center, currentPosition ? 16 : 12);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>'
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
  drawnItems = new L.FeatureGroup().addTo(map);
  map.on(L.Draw.Event.CREATED, async (event) => {
    const layer = event.layer;
    const points = layer.getLatLngs()[0];
    if (points.length < 3) return;
    const coords = points.map((point) => [point.lat, point.lng]);
    if (coords.length && (coords[0][0] !== coords[coords.length - 1][0] || coords[0][1] !== coords[coords.length - 1][1])) {
      coords.push([...coords[0]]);
    }
    try {
      await rpc('hs_save_boundary', { p_room_code: currentRoom, p_polygon: coords });
      showMessage(ui.gameMessage, 'Play area saved for everyone.');
      drawnItems.clearLayers();
      if (boundaryLayer) map.removeLayer(boundaryLayer);
      boundaryLayer = null;
      drawnItems.addLayer(layer);
      lastBoundaryJson = JSON.stringify(coords);
      ui.boundaryLabel.textContent = '✓ Play area saved';
      await refreshGameState();
    } catch (error) {
      showMessage(ui.gameMessage, friendlyError(error), true);
    }
  });
  setTimeout(() => map.invalidateSize(), 200);
  return Promise.resolve();
}

ui.draw.addEventListener('click', () => {
  if (!map || !currentState?.me?.is_host) return;
  if (currentState.game.status === 'running') {
    showMessage(ui.gameMessage, 'Pause the game before changing the boundary.', true);
    return;
  }
  try {
    const drawer = new L.Draw.Polygon(map, {
      allowIntersection: false,
      showArea: true,
      shapeOptions: { color: '#ff626f', weight: 4, fillColor: '#ff626f', fillOpacity: 0.10 }
    });
    drawer.enable();
    showMessage(ui.gameMessage, 'Tap or click at least 3 corners on the map. Finish by tapping the first point.');
  } catch (error) { showMessage(ui.gameMessage, 'Could not start the drawing tool: ' + error.message, true); }
});

ui.start.addEventListener('click', async () => {
  try {
    if (!currentState?.game?.boundary) throw new Error('Draw the playing-area boundary on the map first.');
    await rpc('hs_start_game', { p_room_code: currentRoom });
    await refreshGameState();
    showMessage(ui.gameMessage, 'Game started! The selected players are the seekers.');
  } catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
});
ui.shrinkSize.addEventListener('input', () => { ui.shrinkSizeLabel.textContent = `${ui.shrinkSize.value}%`; });
ui.shrinkStart.addEventListener('click', async () => {
  if (!currentState?.me?.is_host || currentState.game.status !== 'running') return;
  if (!confirm(`Start shrinking the red border to ${ui.shrinkSize.value}% of its current size over 20 minutes? This cannot be undone.`)) return;
  ui.shrinkStart.disabled = true;
  try {
    await rpc('hs_start_boundary_shrink', { p_room_code: currentRoom, p_final_scale: Number(ui.shrinkSize.value) / 100 });
    await refreshGameState();
    showMessage(ui.gameMessage, 'Border shrink started. Everyone has been notified.');
  } catch (error) {
    showMessage(ui.gameMessage, friendlyError(error), true);
    ui.shrinkStart.disabled = false;
  }
});
ui.shrinkToastClose.addEventListener('click', () => ui.shrinkToast.classList.add('hidden'));

ui.pause.addEventListener('click', async () => {
  try { await rpc('hs_pause_game', { p_room_code: currentRoom }); await refreshGameState(); }
  catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
});
ui.resume.addEventListener('click', async () => {
  try { await rpc('hs_resume_game', { p_room_code: currentRoom }); await refreshGameState(); }
  catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
});
ui.end.addEventListener('click', async () => {
  if (!confirm('End the game for everyone?')) return;
  try { await rpc('hs_end_game', { p_room_code: currentRoom }); await refreshGameState(); }
  catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
});
ui.leave.addEventListener('click', async () => {
  if (!confirm('Leave this game and stop sharing your location?')) return;
  try { await rpc('hs_leave_game', { p_room_code: currentRoom }); }
  catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
  stopGameSession();
});
ui.copyRoom.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(currentRoom);
    ui.copyRoom.textContent = 'COPIED';
    setTimeout(() => ui.copyRoom.textContent = 'COPY', 1400);
  } catch { showMessage(ui.gameMessage, 'Room code: ' + currentRoom); }
});
ui.modalClose.addEventListener('click', () => ui.modal.classList.add('hidden'));
ui.roster.addEventListener('click', async (event) => {
  const selectButton = event.target.closest('[data-select-seeker]');
  if (selectButton) {
    if (!currentState?.me?.is_host || currentState.game.status !== 'lobby') return;
    const userId = selectButton.getAttribute('data-select-seeker');
    const selected = currentState.roster.filter(player => player.selected_for_seeker).map(player => player.user_id);
    const next = selected.includes(userId) ? selected.filter(id => id !== userId) : [...selected, userId];
    if (next.length > currentState.game.seeker_count) {
      showMessage(ui.gameMessage, `You can select only ${currentState.game.seeker_count} seeker(s).`, true);
      return;
    }
    selectButton.disabled = true;
    try {
      await rpc('hs_set_seekers', { p_room_code: currentRoom, p_seeker_user_ids: next });
      await refreshGameState();
      showMessage(ui.gameMessage, 'Seeker selection updated.');
    } catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
    return;
  }

  const button = event.target.closest('[data-kick]');
  if (!button) return;
  const userId = button.getAttribute('data-kick');
  if (!confirm('Remove this player from the room?')) return;
  try {
    await rpc('hs_kick_player', { p_room_code: currentRoom, p_target_user_id: userId });
    await refreshGameState();
  } catch (error) { showMessage(ui.gameMessage, friendlyError(error), true); }
});

async function refreshGameState() {
  if (!currentRoom) return;
  const state = await rpc('hs_get_game_state', { p_room_code: currentRoom });
  currentState = state;
  remainingAtLastFetch = state.game.remaining_seconds;
  fetchedAt = Date.now();
  renderState(state);
}

function renderState(state) {
  const game = state.game;
  const me = state.me;
  ui.roomDisplay.textContent = game.room_code;
  ui.status.textContent = game.status.toUpperCase();
  ui.status.className = 'status-chip ' + game.status;
  ui.role.textContent = game.status === 'lobby' ? 'ROLE AT START' : (me.role === 'seeker' ? 'SEEKER' : 'HIDER');
  ui.role.className = 'role-chip ' + (game.status === 'lobby' ? '' : me.role);
  ui.count.textContent = state.roster.length;
  ui.stateLabel.textContent = game.status.toUpperCase();
  ui.hostControls.classList.toggle('hidden', !me.is_host);
  ui.start.classList.toggle('hidden', game.status !== 'lobby');
  const selectedSeekerCount = state.roster.filter(player => player.selected_for_seeker).length;
  const seekerSelectionComplete = selectedSeekerCount === game.seeker_count && state.roster.length > game.seeker_count;
  ui.start.disabled = game.status === 'lobby' && !seekerSelectionComplete;
  if (ui.seekerSelectionStatus) {
    ui.seekerSelectionStatus.textContent = `${selectedSeekerCount} / ${game.seeker_count} SEEKERS SELECTED`;
    ui.seekerSelectionStatus.classList.toggle('complete', seekerSelectionComplete);
  }
  ui.draw.disabled = game.status === 'running' || game.status === 'ended' || !!game.shrink_started_at;
  ui.shrinkStart.disabled = !me.is_host || game.status !== 'running' || !game.boundary || !!game.shrink_started_at || game.status === 'ended';
  ui.shrinkSize.disabled = !me.is_host || game.status !== 'running' || !!game.shrink_started_at;
  ui.shrinkSizeLabel.textContent = `${ui.shrinkSize.value}%`;
  if (game.shrink_started_at) {
    const progress = Math.min(1, Math.max(0, Number(game.shrink_progress) || 0));
    const remaining = Math.ceil((1-progress) * 20 * 60);
    ui.shrinkStatus.textContent = progress >= 1 ? '✓ Final border size reached.' : `Shrinking: ${Math.round(progress*100)}% · ${formatShort(remaining)} remaining.`;
  } else { ui.shrinkStatus.textContent = 'Shrink is not active.'; }
  ui.runningControls.classList.toggle('hidden', !me.is_host || !['running','paused'].includes(game.status));
  ui.pause.classList.toggle('hidden', game.status !== 'running');
  ui.resume.classList.toggle('hidden', game.status !== 'paused');
  ui.end.classList.toggle('hidden', game.status === 'ended');
  ui.boundaryLabel.textContent = game.boundary ? '✓ Play area saved' : 'No boundary saved yet';
  ui.mapCaption.textContent = game.status === 'running' ? 'LIVE GAME MAP' : game.status === 'paused' ? 'GAME PAUSED' : game.status === 'ended' ? 'GAME ENDED' : 'LOBBY — SET THE PLAY AREA';

  const durationSeconds = game.duration_minutes * 60;
  if (game.status === 'lobby') {
    ui.timer.textContent = formatTime(durationSeconds);
    ui.visibility.textContent = 'Waiting for the host to start the game.';
  } else if (game.status === 'ended') {
    ui.timer.textContent = '00:00:00';
    ui.visibility.textContent = 'This game has ended.';
  } else if (game.status === 'paused') {
    ui.timer.textContent = formatTime(game.remaining_seconds ?? 0);
    ui.visibility.textContent = 'The game is paused. Location visibility is paused too.';
  } else {
    ui.timer.textContent = formatTime(game.remaining_seconds ?? 0);
    if (game.final_hour && me.role === 'hider') {
      ui.visibility.textContent = 'FINAL HOUR: Hiders cannot see other players’ locations.';
    } else if (me.role === 'hider' && game.seekers_visible_now) {
      ui.visibility.textContent = 'SEEKERS REVEALED — their locations are visible right now!';
    } else if (me.role === 'hider') {
      ui.visibility.textContent = `Next seeker reveal in ${formatShort(game.seconds_until_visibility)}.`;
    } else {
      ui.visibility.textContent = 'Your map shows the live locations of hiders.';
    }
  }
  if (game.shrink_started_at) {
    const shrinkProgress = Math.min(1, Math.max(0, Number(game.shrink_progress) || 0));
    const shrinkLeft = Math.ceil((1 - shrinkProgress) * 1200);
    ui.visibility.textContent += ` Border shrinking: ${Math.round(shrinkProgress * 100)}% (${formatShort(shrinkLeft)} left).`;
  }

  renderRoster(state);
  renderMap(state);
  renderHostAlerts(state);
  handleShrinkNotice(state);
  if (game.status === 'ended') stopLocationUpdatesOnly();
}

function renderRoster(state) {
  const { roster } = state;
  ui.roster.innerHTML = '';
  roster.forEach((player) => {
    const row = document.createElement('div');
    row.className = 'player-row';
    const initial = document.createElement('div');
    initial.className = 'player-avatar';
    initial.textContent = player.name.slice(0, 1).toUpperCase();
    const info = document.createElement('div');
    info.style.cssText = 'min-width:0;flex:1';
    const name = document.createElement('div');
    name.className = 'player-name';
    name.textContent = player.name + (player.user_id === state.me.user_id ? ' (you)' : '');
    const sub = document.createElement('span');
    sub.className = 'player-sub';
    sub.textContent = player.is_host ? 'GAME HOST' : (player.online ? 'ONLINE' : 'IN LOBBY');
    info.append(name, sub);
    row.append(initial, info);
    if (state.game.status !== 'lobby') {
      const team = document.createElement('span');
      team.className = 'player-team ' + player.role;
      team.textContent = player.role.toUpperCase();
      row.append(team);
    } else {
      if (player.selected_for_seeker) {
        const selected = document.createElement('span');
        selected.className = 'player-team seeker';
        selected.textContent = 'SEEKER';
        row.classList.add('player-row-selected');
        row.append(selected);
      } else {
        const pending = document.createElement('span');
        pending.className = 'player-team';
        pending.textContent = 'HIDER';
        row.append(pending);
      }
      if (state.me.is_host) {
        const toggle = document.createElement('button');
        toggle.className = 'copy-button seeker-toggle' + (player.selected_for_seeker ? ' selected' : '');
        toggle.textContent = player.selected_for_seeker ? 'UNSELECT' : 'MAKE SEEKER';
        toggle.setAttribute('data-select-seeker', player.user_id);
        toggle.setAttribute('aria-label', (player.selected_for_seeker ? 'Remove ' : 'Select ') + player.name + (player.selected_for_seeker ? ' as seeker' : ' as seeker'));
        row.append(toggle);
      }
    }
    if (state.me.is_host && player.user_id !== state.me.user_id && state.game.status === 'lobby') {
      const kick = document.createElement('button');
      kick.className = 'copy-button';
      kick.textContent = 'REMOVE';
      kick.setAttribute('data-kick', player.user_id);
      kick.setAttribute('aria-label', 'Remove ' + player.name);
      row.append(kick);
    }
    ui.roster.append(row);
  });
}

function renderMap(state) {
  if (!map || !markerLayer) return;
  markerLayer.clearLayers();
  const players = state.visible_players || [];
  players.forEach((player) => {
    const role = player.role === 'seeker' ? 'seeker' : 'hider';
    const icon = L.divIcon({ className: '', html: `<div class="player-map-icon ${role}"><span>${escapeHtml(player.name.slice(0,1).toUpperCase())}</span></div>`, iconSize: [31,31], iconAnchor: [15,29] });
    L.marker([player.latitude, player.longitude], { icon }).bindPopup(`<strong>${escapeHtml(player.name)}</strong><br>${role.toUpperCase()}`).addTo(markerLayer);
  });
  if (currentPosition && state.game.status === 'running') {
    const coords = currentPosition.coords;
    const youIcon = L.divIcon({ className: '', html: '<div class="you-pulse"></div>', iconSize: [22,22], iconAnchor: [11,11] });
    if (localMarker) map.removeLayer(localMarker);
    localMarker = L.marker([coords.latitude, coords.longitude], { icon: youIcon, zIndexOffset: 1000 }).bindPopup('Your location').addTo(map);
  }
  const boundary = state.game.boundary;
  const boundaryJson = boundary ? JSON.stringify(boundary) : '';
  if (boundaryJson !== lastBoundaryJson) {
    if (boundaryLayer) map.removeLayer(boundaryLayer);
    if (boundary && boundary.length >= 4) {
      boundaryLayer = L.polygon(boundary, { color: '#ff626f', weight: 4, fillColor: '#ff626f', fillOpacity: 0.10, dashArray: '7 6' }).addTo(map);
    } else boundaryLayer = null;
    lastBoundaryJson = boundaryJson;
  }
  if (boundaryLayer && !map.hasLayer(boundaryLayer)) boundaryLayer.addTo(map);
  animateShrinkingBoundary(state);
  if (state.me.is_host && drawnItems && boundaryLayer && drawnItems.getLayers().length === 0) {
    // Keep the host drawing layer separate from the shared boundary display.
  }
}

function handleShrinkNotice(state) {
  const game = state.game;
  const startedAt = game.shrink_started_at || null;
  if (!shrinkStateInitialized) {
    shrinkStateInitialized = true;
    lastShrinkStartedAt = startedAt;
    return;
  }
  if (startedAt && startedAt !== lastShrinkStartedAt) {
    lastShrinkStartedAt = startedAt;
    showShrinkToast(`The red play-area border is now shrinking. It will reach ${Math.round(Number(game.shrink_final_scale || 0.4) * 100)}% size in 20 minutes.`);
    notify('The border is shrinking!', 'The play area will smoothly shrink to its final size over 20 minutes.');
    playBeep();
  } else if (!startedAt) {
    lastShrinkStartedAt = null;
  }
}

function showShrinkToast(message) {
  ui.shrinkToastText.textContent = message;
  ui.shrinkToast.classList.remove('hidden');
  clearTimeout(shrinkToastTimer);
  shrinkToastTimer = setTimeout(() => ui.shrinkToast.classList.add('hidden'), 12000);
}

function getShrinkProgress(game) {
  if (!game.shrink_started_at) return 0;
  const start = new Date(game.shrink_started_at).getTime();
  const endTime = game.status === 'paused' && game.paused_at ? new Date(game.paused_at).getTime() : Date.now();
  const duration = Math.max(1, Number(game.shrink_duration_seconds) || 1200) * 1000;
  return Math.min(1, Math.max(0, (endTime - start) / duration));
}

function scalePolygon(polygon, scale) {
  if (!Array.isArray(polygon) || polygon.length < 3) return polygon;
  const center = polygon.reduce((sum, point) => [sum[0] + Number(point[0]), sum[1] + Number(point[1])], [0,0]).map(value => value / polygon.length);
  return polygon.map(point => [center[0] + (Number(point[0]) - center[0]) * scale, center[1] + (Number(point[1]) - center[1]) * scale]);
}

function animateShrinkingBoundary(state) {
  const game = state.game;
  if (!boundaryLayer || !game.shrink_started_at || !Array.isArray(game.shrink_start_boundary)) return;
  if (shrinkAnimationFrame) cancelAnimationFrame(shrinkAnimationFrame);
  const tick = () => {
    if (!currentState || !boundaryLayer) return;
    const progress = getShrinkProgress(game);
    const finalScale = Number(game.shrink_final_scale) || 0.4;
    const scale = 1 - (1 - finalScale) * progress;
    boundaryLayer.setLatLngs(scalePolygon(game.shrink_start_boundary, scale));
    if (progress < 1 && game.status === 'running') shrinkAnimationFrame = requestAnimationFrame(tick);
    else shrinkAnimationFrame = null;
  };
  tick();
}

function renderHostAlerts(state) {
  const alerts = state.host_alerts || [];
  if (!state.me.is_host || !alerts.length) return;
  const overdue = alerts.filter((alert) => alert.overdue);
  if (overdue.length) {
    showMessage(ui.gameMessage, '⚠ Boundary timer expired for: ' + overdue.map((a) => a.name).join(', '), true);
  } else {
    showMessage(ui.gameMessage, 'Boundary warning: ' + alerts.map((a) => `${a.name} (${Math.max(0, 30-a.seconds_outside)}s left)`).join(', '));
  }
}

function startLocationWatch() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(
    (position) => {
      currentPosition = position;
      const accuracy = Math.round(position.coords.accuracy || 0);
      ui.gpsStatus.textContent = currentState?.game?.boundary && accuracy > 60
        ? `GPS ACCURACY TOO LOW (±${accuracy}M)`
        : `GPS: ±${accuracy}M`;
      if (map && localMarker && currentState?.game?.status === 'running') renderMap(currentState);
    },
    (error) => { ui.gpsStatus.textContent = 'GPS: ' + (error.code === 1 ? 'PERMISSION DENIED' : 'SIGNAL UNAVAILABLE'); },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
  );
}

async function sendLocation() {
  if (!currentRoom || !currentState || currentState.game.status !== 'running' || !currentPosition) return;
  const now = Date.now();
  if (now - lastLocationSentAt < 4500) return;
  const { latitude, longitude, accuracy } = currentPosition.coords;
  try {
    const result = await rpc('hs_update_location', {
      p_room_code: currentRoom,
      p_latitude: latitude,
      p_longitude: longitude,
      p_accuracy_m: Math.max(0, accuracy || 0)
    });
    lastLocationSentAt = now;
    if (result.outside) {
      if (!lastOutside) {
        showBoundaryWarning(result.seconds_left);
        notify('Boundary warning', 'You are outside the playing area. Return within 30 seconds.');
      }
      lastOutside = true;
      if (!ui.modal.classList.contains('hidden')) ui.countdown.textContent = result.seconds_left;
      if (result.seconds_left === 0) showMessage(ui.gameMessage, 'Your 30-second boundary return time has expired.', true);
    } else {
      if (lastOutside) {
        ui.modal.classList.add('hidden');
        showMessage(ui.gameMessage, 'You are back inside the playing area.');
      }
      lastOutside = false;
    }
    if (!result.boundary_monitoring && currentState.game.boundary) {
      ui.gpsStatus.textContent = 'GPS ACCURACY TOO LOW FOR BORDER CHECK';
    }
  } catch (error) {
    showMessage(ui.gameMessage, friendlyError(error), true);
  }
}

function showBoundaryWarning(seconds) {
  ui.modalText.textContent = 'Your GPS position is outside the playing area.';
  ui.countdown.textContent = String(seconds ?? 30);
  ui.modal.classList.remove('hidden');
  playBeep();
}

function playBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!soundContext) soundContext = new AudioCtx();
    if (soundContext.state === 'suspended') soundContext.resume();
    const oscillator = soundContext.createOscillator();
    const gain = soundContext.createGain();
    oscillator.type = 'sine'; oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.001, soundContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, soundContext.currentTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, soundContext.currentTime + 0.35);
    oscillator.connect(gain); gain.connect(soundContext.destination);
    oscillator.start(); oscillator.stop(soundContext.currentTime + 0.36);
  } catch { /* Audio may be blocked until the next tap. */ }
}

async function requestNotifications() {
  if (!('Notification' in window) || notificationPermissionAsked) return;
  notificationPermissionAsked = true;
  if (Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch { /* optional feature */ }
  }
}
function notify(title, body) {
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification(title, { body }); } catch { /* browser may block it */ }
  }
}

function updateLocalCountdown() {
  if (!currentState) return;
  const game = currentState.game;
  if (game.status === 'running' && Number.isFinite(remainingAtLastFetch)) {
    const elapsed = Math.floor((Date.now() - fetchedAt) / 1000);
    ui.timer.textContent = formatTime(Math.max(0, remainingAtLastFetch - elapsed));
  }
  if (ui.modal && !ui.modal.classList.contains('hidden') && currentState.me.outside_since) {
    const elapsed = Math.floor((Date.now() - new Date(currentState.me.outside_since).getTime()) / 1000);
    ui.countdown.textContent = String(Math.max(0, 30 - elapsed));
  }
}

function formatTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  return [hours, minutes, secs].map((n) => String(n).padStart(2, '0')).join(':');
}
function formatShort(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  if (safe < 60) return `${safe}s`;
  return `${Math.floor(safe / 60)}m ${safe % 60}s`;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
}

function stopLocationUpdatesOnly() {
  clearInterval(locationTimer);
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}
function stopGameSession() {
  clearInterval(pollTimer); clearInterval(locationTimer); clearInterval(countdownTimer);
  stopLocationUpdatesOnly();
  currentRoom = null; currentState = null; currentPosition = null;
  lastOutside = false; lastBoundaryJson = ''; lastShrinkStartedAt = null; shrinkStateInitialized = false;
  if (shrinkAnimationFrame) cancelAnimationFrame(shrinkAnimationFrame); shrinkAnimationFrame = null;
  clearTimeout(shrinkToastTimer);
  if (map) { map.remove(); map = null; markerLayer = null; boundaryLayer = null; localMarker = null; drawnItems = null; }
  ui.modal.classList.add('hidden');
  ui.game.classList.add('hidden'); ui.setup.classList.remove('hidden');
  ui.room.value = '';
  showMessage(ui.setupMessage, 'You left the game. Your location is no longer being sent.');
}

window.addEventListener('beforeunload', () => {
  stopLocationUpdatesOnly();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentRoom) refreshGameState().catch(() => {});
});

if (!configured) {
  showMessage(ui.setupMessage, 'SETUP NEEDED: Add your Supabase URL and public key to config.js, then reload this page.', true);
  ui.create.disabled = true; ui.join.disabled = true;
}

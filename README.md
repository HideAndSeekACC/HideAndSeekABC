# Hide & Seek — multiplayer GPS web app

This is a real web app project, not just a mockup. The frontend is static HTML/CSS/JavaScript and can be published with GitHub Pages. Supabase provides anonymous player identities and the private database/RPC API.

## What is included

- Create a private 8-character room code or join one.
- A live Leaflet/OpenStreetMap map with GPS player markers.
- The host draws a custom polygon play area on the map.
- The host chooses the number of seekers and game length before creating the room. Roles are randomly assigned on the server when the host starts.
- Default game length: 4 hours.
- Hiders see other hiders. Seekers see hiders. Hiders see seekers for the configured reveal window every 10 minutes (default 30 seconds).
- During the final hour, hiders cannot see other players' locations.
- If a reliable GPS fix places a player outside the play area, that player gets a beep and a 30-second return countdown. The host sees a boundary alert.
- Pause, resume, end, remove a lobby player, copy room code, and leave game.
- Location coordinates are not directly readable from the database. The SQL API returns only the location markers permitted for the signed-in player's role.

## 1. Create a Supabase project

1. Open [Supabase](https://supabase.com/) and create a project. The Free plan is enough for a small test game within its published quotas; free projects may pause after a period of inactivity.
2. In your project, open **Authentication → Sign In / Providers** and enable **Anonymous Sign-Ins**.
3. Open **SQL Editor**, create a new query, paste the entire contents of `schema.sql`, and run it.
4. Open **Project Settings → API** (or the API keys section). Copy the **Project URL** and the **publishable/anon public key**.
5. Open `config.js` and replace the two placeholder values. Do not use the `service_role` key. The public key belongs in a browser app; the database permissions and SQL functions are what protect game data.

Supabase docs: [Anonymous sign-ins](https://supabase.com/docs/guides/auth/auth-anonymous) · [Pricing](https://supabase.com/pricing)

## 2. Publish on GitHub Pages

1. Open your existing `HideAndSeek` GitHub repository.
2. Upload/replace these files in the repository's root: `index.html`, `styles.css`, `app.js`, and `config.js`. Keep `schema.sql` and `README.md` in the repository too so you have the setup files.
3. Commit the changes to the branch used by GitHub Pages (usually `main`).
4. In GitHub, open **Settings → Pages** and make sure it publishes from the root of that branch.
5. Open the published HTTPS website on your phone. The browser needs HTTPS for GPS access.

## 3. Play a test game

1. Open the website on two devices or two separate browser profiles.
2. Each player enters a name, checks the location-sharing consent box, and allows location access.
3. One player creates the room and shares the 8-character code with the others.
4. The host draws the play area by tapping/clicking at least three corners on the map. Finish the polygon by tapping/clicking its first point.
5. The host presses **Start Game**. The server randomly assigns seekers.
6. Keep the website open while playing so GPS updates can be sent. Leaving the page stops new location updates; old markers disappear from other players' maps after about 90 seconds.

## Safety and privacy notes

- Only invite friends who understand and agree that their live location is shared under the game's visibility rules.
- Use a public, agreed play area that everyone can safely reach. Do not set boundaries through roads, private property, water, construction sites, or other unsafe places. Make sure a parent/guardian knows the plan.
- A phone browser may suspend GPS updates when the screen is locked or the tab is in the background. Keep the site open and check the GPS indicator.
- GPS is approximate. This project only enforces the boundary when reported accuracy is 60 metres or better, so warnings may be delayed or absent when GPS is poor.
- The 30-second boundary warning is enforced when the player's browser sends another location update. If the phone loses signal or the page is closed, no web app can guarantee an immediate alert.
- A browser may block sound or notifications until the player has interacted with the page. The in-page alert still appears when a location update arrives.
- Anonymous accounts are tied to the browser's saved session. Clearing browser data or switching devices creates a new anonymous identity; a player may need to rejoin the room.

## Important technical details

- This app uses client polling about every 4.5 seconds rather than a persistent realtime subscription. That is simpler for GitHub Pages and small friend-group testing.
- Only `hs_get_game_state` returns other players' coordinates, and it filters them on the database server by role and game phase.
- Direct client reads and writes to `hs_games` and `hs_players` are revoked. Do not add broad read policies to these tables.
- Do not publish a Supabase service-role key. It must never be placed in frontend code.
- If you change the reveal interval from 10 minutes, update the value passed by the create-game call and the on-screen rules text together.

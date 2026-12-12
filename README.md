# Titan-Redeemer-5000

Standalone Node.js tool that redeems Minecraft Dungeons II cape/code codes with a
Microsoft account. It obtains the VEX session token itself — no game launch and
no manual token capture.

## Usage

```powershell
node redeem.js --code ALWA-YSFR-OSTY
```

The tool opens the Microsoft sign-in page and shows a one-time code (it requests
a fresh code if one lapses). Requirements: Node 18+ and a Microsoft account with
an Xbox profile (free to create at xbox.com).

The sign-in is cached in `.msa-cache.json` so later runs skip the browser.
Use `node redeem.js --logout` to forget it.

## Flow

1. Microsoft device-code sign-in (OAuth)
2. Xbox Live user auth (RPS) + Win32 device token + XSTS
3. PlayFab `LoginWithXbox` (TitleId `83156`) → PlayFabId + SessionTicket
4. `POST https://vex.minecraftservices.com/login/playfab` → VEX session JWT
5. `POST https://vex.minecraftservices.com/spicewood/codes/claim`
   with `Authorization: Bearer <session>` and `{"redeemCode":{"code":"<CODE>"}}`

A `409` response means the code was already redeemed.

## Notes

`/login/playfab` accepts `platformToken` (XSTS for the Minecraft relying party),
`playfabToken` (PlayFab SessionTicket) and `platformName` (gamertag). The title
ID `83156` is the one embedded in the game's PlayFab ticket; use `--titleid` to
override it. If the relying party or ticket shape ever changes, the tool prints
every combination it tried and the server's error so it can be adjusted.

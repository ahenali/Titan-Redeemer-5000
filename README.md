# Titan-Redeemer-5000

Standalone Node.js tool that redeems Minecraft Dungeons II cape/code codes with a
Microsoft account. It obtains the VEX session token itself — no game launch and
no manual token capture.

## Usage

```powershell
node redeem.js --code ALWA-YSFR-OSTY
```

Follow the device-code prompt in the browser. Requirements: Node 18+ and a
Microsoft account with an Xbox profile (free to create at xbox.com).

The sign-in is cached in `.msa-cache.json` so later runs skip the browser.
Use `node redeem.js --logout` to forget it.

## Flow

1. Microsoft device-code sign-in (OAuth)
2. Xbox Live user auth (RPS) + Win32 device token + XSTS
3. PlayFab `LoginWithXbox` (TitleId `B980A`) → PlayFabId + SessionTicket
4. `POST https://vex.minecraftservices.com/login/playfab` → VEX session JWT
5. `POST https://vex.minecraftservices.com/spicewood/codes/claim`
   with `Authorization: Bearer <session>` and `{"redeemCode":{"code":"<CODE>"}}`

A `409` response means the code was already redeemed.

## Notes

`/login/playfab` accepts `platformToken` (XSTS), `playfabToken` (PlayFab
SessionTicket) and `platformName` (gamertag). If the XSTS relying party or the
ticket shape the service expects ever changes, the tool prints which
combination it tried and the server's error so it can be adjusted.

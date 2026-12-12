# Titan Redeemer 5000

Redeems Minecraft Dungeons II cape codes on a Microsoft account. It signs in,
obtains the VEX session token, and submits the claim — no game launch and no
manual token capture.

## Desktop app (Windows)

Download **TitanRedeemer5000.exe** from the [Releases](https://github.com/ahenali/Titan-Redeemer-5000/releases/latest) page.

1. Open `TitanRedeemer5000.exe`.
2. Enter a cape code.
3. Click **Redeem** and sign in with the Microsoft account in the browser window that opens.

No install required. The sign-in is saved on this PC until you click **Sign out**.

## Command-line (Node.js)

```powershell
node redeem.js --code ALWA-YSFR-OSTY
```

Requires Node 18+. The sign-in is cached in `.msa-cache.json`; use
`node redeem.js --logout` to forget it.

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

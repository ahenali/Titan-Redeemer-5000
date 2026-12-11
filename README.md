# mc-dungeons2-cape-redeemer

Standalone Node.js tool that redeems Minecraft Dungeons II cape codes via Microsoft sign-in, without launching the game.

## Usage

```powershell
node redeem.js --code ALWAYSFROSTY
```

Follow the device-code prompt in the browser. Requirements: Node 18+, a Microsoft account that owns/plays Minecraft Dungeons II.

## Flow

1. MSA device-code sign-in
2. Xbox Live/Minecraft/PlayFab XSTS + PlayFab LoginWithXbox (TitleId B980A)
3. Fetch an entitlement token from `https://xbox-tokens.online-fix.me:2053/9P5786PJB9RP`
4. `POST https://vex.minecraftservices.com/spicewood/codes/claim` with `Authorization: Bearer <entitlement token>` and a JSON body `{"redeemCode":{"code":"<CODE>"}}`

Evidence: strings from `Dungeons-WinGDK-Shipping.exe` and live capture of the game's HTTP calls.

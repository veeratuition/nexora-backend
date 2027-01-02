# NEXORA Voice & Video Calling – Source Update Report

## ఈ ప్యాకేజీలో చేసిన source changes

### Flutter
- Existing call screen లో notification action stream కు `return` action handling జోడించబడింది.
- Audio output picker ద్వారా Earpiece / Speaker / Bluetooth ఎంపికలు జోడించబడ్డాయి.
- Android route selection failure వచ్చినప్పుడు UI లో error చూపిస్తుంది; కేవలం icon మార్చదు.
- Existing WebRTC peer connection, local/remote tracks, ICE restart మరియు minimized route behavior ను అలాగే ఉంచి call-related మార్పులకే పరిమితం చేశారు.

### Android native
- Ongoing-call notification లో Mute, End call, Return to call actions జోడించబడ్డాయి.
- Notification actions `varna/call-actions` EventChannel ద్వారా Flutter call controller కు పంపబడతాయి.
- Android 12+ Bluetooth Connect runtime permission request handler జోడించబడింది.
- Bluetooth communication route లో SCO మరియు BLE headset device types రెండింటినీ పరిశీలిస్తుంది.

### Backend
- Flutter వాడుతున్న `GET /calls/:id/ice-config` endpoint జోడించబడింది; participant authorization మరియు short-lived TURN credentials ఉన్నాయి.
- Flutter వాడుతున్న `POST /calls/:id/answer` మరియు `POST /calls/:id/end` endpoints జోడించబడ్డాయి.
- Call start సమయంలో active-session conflict check జోడించబడింది.
- `last_heartbeat_at` migration మరియు Socket.IO call heartbeat update జోడించబడ్డాయి.
- Stale ringing / accepted call cleanup job జోడించబడింది.

## అవసరమైన backend environment

```env
TURN_URLS=turn:your-turn-host:3478,turns:your-turn-host:5349
TURN_SHARED_SECRET=YOUR_COTURN_STATIC_AUTH_SECRET
TURN_CREDENTIAL_TTL_SECONDS=3600
```

TURN_SHARED_SECRET ను backend environment లో మాత్రమే ఉంచాలి. Flutter source లో పెట్టకూడదు.

## Android permissions

Existing manifest permissions include INTERNET, CAMERA, RECORD_AUDIO, MODIFY_AUDIO_SETTINGS, BLUETOOTH_CONNECT, WAKE_LOCK, POST_NOTIFICATIONS, FOREGROUND_SERVICE, FOREGROUND_SERVICE_MICROPHONE, FOREGROUND_SERVICE_CAMERA. Runtime Bluetooth Connect request handler కూడా ఉంది.

## Deployment

1. Backend లో dependencies install చేయండి: `npm ci`.
2. Environment variables configure చేయండి.
3. Database migrations auto-run అవుతాయని backend startup flow లోని migration runner ను ఉపయోగించండి; migration `014_call_reliability.sql` కూడా అమలవుతుంది.
4. `npm test` run చేయండి.
5. Backend deploy చేసి logs పరిశీలించండి.
6. Flutter project root లో `flutter pub get`, `flutter analyze`, `flutter test`, `flutter build apk --release` run చేయండి.

## Verification status (ఈ build environment)

- Node syntax checks: PASS (`server.js`, `messaging/routes.js`, `push.js`).
- `npm ci`: environment time limit లో పూర్తికాలేదు; node_modules లో zod/jsonwebtoken వంటి packages missing గా మిగిలాయి.
- `npm test`: NOT PASS – dependency installation incomplete కావడంతో test modules import error తో ఆగాయి; ఇది test assertion failure కాదు.
- Flutter SDK / Dart SDK: ఈ environment లో లేవు; `flutter analyze`, Flutter tests, APK build run చేయలేకపోయాం.
- Android physical devices, Firebase/FCM, PostgreSQL, TURN endpoint: ఈ environment లో అందుబాటులో లేవు; two-device WebRTC, notification action, Bluetooth routing, PiP/background reliability end-to-end verify కాలేదు.

## Release caveat

ఈ source bundle లో calling-path gaps మరియు native notification/audio route code మెరుగుపరచబడ్డాయి. కానీ WhatsApp స్థాయి production reliability అని ప్రకటించడానికి ముందు Flutter build, backend integration tests, real TURN configuration మరియు కనీసం రెండు Android devices పై voice/video, Bluetooth, lock-screen, background మరియు network-switch tests తప్పనిసరి.

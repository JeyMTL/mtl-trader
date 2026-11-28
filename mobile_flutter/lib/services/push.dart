import 'dart:async';
import 'dart:io' show Platform;

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';

import '../core/config.dart';
import 'journal_api.dart';
import 'mt5_freezer.dart';

/// Runs in its own isolate when a data-only push arrives and the journal is not
/// in front — including when the app was killed.
///
/// This is the only place the server can reach a phone whose app is not open,
/// which is exactly the phone sitting in MetaTrader. It writes the soft lock's
/// answer to the store the accessibility service reads; the service's listener
/// then puts the cover up. A notification-type message never reaches here on
/// Android, so `notifyDailyStop` sends data only.
@pragma('vm:entry-point')
Future<void> mt5CoverBackgroundHandler(RemoteMessage message) async {
  try {
    await Mt5Freezer.applyPush(message.data);
    // One line, because "the cover did not appear" has to be distinguishable
    // from "the message never arrived" when a trader reports it.
    debugPrint('mt5 cover applied: ${message.data}');
  } catch (error, stack) {
    // A background isolate that throws is invisible unless it is said out loud,
    // and "the cover did not appear" needs to distinguish this from a message
    // that never arrived.
    debugPrint('mt5CoverBackgroundHandler failed: $error\n$stack');
  }
}

/// Server-sent notifications, delivered by Firebase Cloud Messaging.
///
/// The phone cannot be woken by the web app, so anything the server decides —
/// a broker connection that stopped working, a subscription about to lapse, a
/// prop-rule breach found on the server — needs a channel that exists when the
/// app is closed. That is this one.
///
/// Local alerts stay where they are: the journal reminder and the daily stop are
/// scheduled by `flutter_local_notifications` and must never depend on a network
/// round trip or on the server being funded.
///
/// With no Firebase values in the build this class does nothing at all, so an
/// APK built without them is exactly the app it was before.
class PushService {
  PushService._();

  /// One setup for the whole process, shared by every caller.
  ///
  /// `start()` is called from the shell's `initState` and again from the auth
  /// stream, which often fire in the same frame. A plain "initialise if not
  /// initialised yet" left a window where both awaited `initializeApp`, and the
  /// loser threw `FirebaseApp name [DEFAULT] already exists!` — which marked push
  /// broken for the rest of the session. Holding the future itself makes the
  /// concurrent calls await the same setup instead of racing for it.
  static Future<FirebaseMessaging?>? _setup;
  static JournalApi? _api;
  static bool _failed = false;
  static bool _listening = false;

  /// Whether this build carries a Firebase project.
  static bool get isConfigured => AppConfig.pushConfigured;

  /// Registers this device with Firebase and uploads the token to the backend.
  ///
  /// Safe to call more than once: the SDK setup and the permission request
  /// happen once, while registration is repeated, because the token only has an
  /// owner after someone signs in. That is why the shell calls it both at
  /// startup and on every sign-in.
  static Future<void> start(JournalApi api) async {
    if (_failed || !isConfigured) return;
    _api = api;

    // Registered before anything can fail, and before the app is ever
    // backgrounded: Android hands a data-only message to this handler only if a
    // handler existed when the message arrived. It does not depend on the
    // notification permission either — a trader who declined banners still gets
    // the cover.
    if (!_listening) {
      FirebaseMessaging.onBackgroundMessage(mt5CoverBackgroundHandler);
      _listening = true;
    }

    try {
      final messaging = await (_setup ??= _initialise());
      if (messaging == null) return;
      // Registration emits on `onRegistered`, which `_initialise` is already
      // listening to; calling it again after a sign-in re-emits the token.
      await messaging.register();
    } catch (error, stack) {
      // No Play services, a blocked project, a phone with no network: none of
      // that is a reason for the journal to fail to open. Logged rather than
      // swallowed, because a silent failure here is indistinguishable from
      // "the server never sent anything" when a notification does not arrive.
      debugPrint('PushService.start failed: $error\n$stack');
      _failed = true;
    }
  }

  static Future<FirebaseMessaging?> _initialise() async {
    // `apps.isEmpty` is not enough on its own: the default app can be created
    // by another caller between the check and the call, so a duplicate is the
    // expected outcome rather than an error.
    try {
      await Firebase.initializeApp(
        options: FirebaseOptions(
          apiKey: AppConfig.firebaseApiKey,
          appId: AppConfig.firebaseAppId,
          messagingSenderId: AppConfig.firebaseSenderId,
          projectId: AppConfig.firebaseProjectId,
          storageBucket: AppConfig.firebaseStorageBucket.isEmpty
              ? null
              : AppConfig.firebaseStorageBucket,
        ),
      );
    } on FirebaseException catch (error) {
      if (error.code != 'duplicate-app') rethrow;
    }

    final messaging = FirebaseMessaging.instance;
    // Android 13+ and iOS both ask here; a refusal is a normal answer, not an
    // error, and the app continues without notifications.
    final settings = await messaging.requestPermission(
      alert: true,
      badge: true,
      sound: true,
    );
    if (settings.authorizationStatus == AuthorizationStatus.denied) {
      return null;
    }

    // FCM rotates tokens (reinstall, restore, a long-idle device) and re-emits
    // on every registration. The server upserts on token, so a repeat is a write
    // to one row, not a duplicate device.
    messaging.onRegistered.listen((token) {
      final api = _api;
      if (api != null) unawaited(_send(api, token));
    });

    return messaging;
  }

  static Future<void> _send(JournalApi api, String token) async {
    if (token.isEmpty) return;
    try {
      await api.registerPushToken(
        token: token,
        platform: Platform.isIOS ? 'ios' : 'android',
      );
    } catch (_) {
      // Retried on the next launch; a token that never lands is one missing
      // notification, not a broken session.
    }
  }
}

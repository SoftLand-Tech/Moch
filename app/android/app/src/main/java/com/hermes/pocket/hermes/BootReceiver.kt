package com.hermes.pocket.hermes

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * Warm the embedded runtime BEFORE the user opens the app.
 *
 * The agent gateway takes seconds to come up from a cold process, and that
 * cost used to be paid on the first open after every device restart — while
 * scheduled automations could not fire at all until the app had been opened
 * once. BOOT_COMPLETED / MY_PACKAGE_REPLACED start the same runtime and
 * foreground service that Application.onCreate would, so the first open finds
 * the guest already serving.
 *
 * No-op until the Linux guest is installed: a fresh install never sees a
 * notification it did not ask for (the Rust supervisor refuses to start
 * without a guest anyway). The work runs off the main thread under goAsync();
 * every failure is swallowed — a warm start is an optimization, never a reason
 * to disturb a boot. Starting a foreground service from these two broadcasts
 * is explicitly exempt from background-start limits, and specialUse (API 34+)
 * is not among the FGS types Android 15 forbids from BOOT_COMPLETED.
 */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    val app = context.applicationContext
    val pending = goAsync()
    Thread(
        {
          try {
            if (HermesRuntime.isOpenCodeThinker(app)) {
              Log.i(TAG, "boot warm start skipped: OpenCode thinker")
              return@Thread
            }
            MochNative.ensureInitialized(app)
            if (guestInstalled()) {
              HermesRuntime.start(app)
              HermesService.start(app)
              Log.i(TAG, "boot warm start: runtime + foreground service launched")
            } else {
              Log.i(TAG, "boot warm start skipped: no Linux guest installed")
            }
          } catch (e: Throwable) {
            Log.w(TAG, "boot warm start skipped: ${e.message}")
          } finally {
            pending.finish()
          }
        },
        "moch-boot-warm",
    )
      .start()
  }

  /** `nativeLinuxStatus(false)` serves the cached size — never walks the rootfs. */
  private fun guestInstalled(): Boolean {
    return try {
      JSONObject(MochNative.nativeLinuxStatus(false)).optBoolean("bootstrapped", false)
    } catch (_: Throwable) {
      false
    }
  }

  private companion object {
    const val TAG = "MochHermes"
  }
}

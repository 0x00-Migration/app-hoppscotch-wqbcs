import * as E from "fp-ts/Either"
import { runGQLSubscription } from "~/helpers/backend/GQLClient"
import { bulkApplySettings, getDefaultSettings } from "~/newstore/settings"
import { platform } from "~/platform"
import { SettingsPlatformDef } from "~/platform/settings"
import { runDispatchWithOutSyncing } from ".."
import {
  createUserSettings,
  getUserSettings,
  runUserSettingsUpdatedSubscription,
} from "./api"
import { settingsSyncer } from "./sync"

function initSettingsSync() {
  const authEvents$ = platform.auth.getAuthEventsStream()
  const currentUser$ = platform.auth.getCurrentUserStream()
  settingsSyncer.startStoreSync()
  settingsSyncer.setupSubscriptions(setupSubscriptions)

  currentUser$.subscribe(async (user) => {
    if (user) {
      // load the settings
      loadUserSettings()
    }
  })

  authEvents$.subscribe((event) => {
    if (event.event == "login" || event.event == "token_refresh") {
      settingsSyncer.startListeningToSubscriptions()
    }

    if (event.event == "logout") {
      settingsSyncer.stopListeningToSubscriptions()
    }
  })
}

async function loadUserSettings() {
  const res = await getUserSettings()

  // create user settings if it doesn't exist
  if (E.isLeft(res) && res.left.error == "user_settings/not_found") {
    const createRes = await createUserSettings(
      JSON.stringify(getDefaultSettings())
    )

    if (E.isRight(createRes)) {
      runDispatchWithOutSyncing(() => {
        bulkApplySettings(
          parseProperties(createRes.right.createUserSettings.properties)
        )
      })
    }
  } else if (E.isRight(res)) {
    runDispatchWithOutSyncing(() => {
      bulkApplySettings(parseProperties(res.right.me.settings.properties))
    })
  }
}


/**
 * Settings rows can legitimately have no `properties` yet (the column is
 * nullable and the row is created before it is filled), so every read goes
 * through this instead of parsing `undefined`.
 */
function parseProperties(properties: string | null | undefined): any {
  if (properties === undefined || properties === null) return {}
  try {
    return JSON.parse(properties)
  } catch {
    return {}
  }
}

function setupSubscriptions() {
  let subs: ReturnType<typeof runGQLSubscription>[1][] = []

  const userSettingsUpdatedSub = setupUserSettingsUpdatedSubscription()

  subs = [userSettingsUpdatedSub]

  return () => {
    subs.forEach((sub) => sub.unsubscribe())
  }
}

function setupUserSettingsUpdatedSubscription() {
  const [userSettingsUpdated$, userSettingsUpdatedSub] =
    runUserSettingsUpdatedSubscription()

  userSettingsUpdated$.subscribe((res) => {
    if (E.isRight(res)) {
      runDispatchWithOutSyncing(() => {
        // The event can arrive before the settings row has any properties
        // (it is published on first sign-in); parse nothing rather than throw.
        bulkApplySettings(
          parseProperties(res.right.userSettingsUpdated.properties)
        )
      })
    }
  })

  return userSettingsUpdatedSub
}

export const def: SettingsPlatformDef = {
  initSettingsSync,
}

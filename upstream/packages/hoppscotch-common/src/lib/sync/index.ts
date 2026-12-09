import { Observable } from "rxjs"
import DispatchingStore from "~/newstore/DispatchingStore"

export type DispatchersOf<T extends DispatchingStore<any, any>> =
  T extends DispatchingStore<any, infer U>
    ? U extends Record<infer D, any>
      ? D
      : never
    : never

export type StoreSyncDefinitionOf<T extends DispatchingStore<any, any>> = {
  [x in DispatchersOf<T>]?: T extends DispatchingStore<any, infer U>
    ? U extends Record<x, any>
      ? U[x] extends (x: any, y: infer Y) => any
        ? (payload: Y) => void
        : never
      : never
    : never
}

// True while dispatches should be forwarded to the sync layer. Flipped to
// false inside runDispatchWithOutSyncing so changes applied from incoming
// subscription payloads don't echo back to the backend.
let _shouldSync = true

export function runDispatchWithOutSyncing(func: () => void) {
  _shouldSync = false
  try {
    func()
  } finally {
    _shouldSync = true
  }
}

export const getSyncInitFunction = <T extends DispatchingStore<any, any>>(
  store: T,
  storeSyncDefinition: StoreSyncDefinitionOf<T>,
  shouldSyncValue: () => boolean,
  shouldSyncObservable?: Observable<boolean>
) => {
  let startSubscriptions: (() => () => void) | undefined
  let stopSubscriptions: (() => void) | undefined

  let oldSyncStatus = shouldSyncValue()

  // Declared before the synchronously-emitting subscribe below, which can call
  // startListeningToSubscriptions() -> stopListeningToSubscriptions()/start
  // while this closure is still initialising (reading it before its `let`
  // would be a TDZ error in the built bundle).
  let waitingToStart = false

  // Start and stop the subscriptions according to the sync settings from profile
  shouldSyncObservable?.subscribe((newSyncStatus) => {
    if (oldSyncStatus && !newSyncStatus) {
      stopListeningToSubscriptions()
    } else if (newSyncStatus) {
      startListeningToSubscriptions()
    }

    oldSyncStatus = newSyncStatus
  })

  function startStoreSync() {
    store.dispatches$.subscribe((actionParams) => {
      // typescript cannot understand that the dispatcher can be the index, so casting to any
      if ((storeSyncDefinition as any)[actionParams.dispatcher]) {
        const dispatcher = actionParams.dispatcher
        const payload = actionParams.payload

        const operationMapperFunction = (storeSyncDefinition as any)[dispatcher]

        if (operationMapperFunction && _shouldSync && shouldSyncValue()) {
          operationMapperFunction(payload)
        }
      }
    })
  }

  // Set when a sync wants its subscriptions before the start function is
  // installed: the auth events that ask for them can arrive while this module
  // and its syncers are still initialising, and until now the request was only
  // logged and dropped, so nothing was ever subscribed to and a second window
  // never saw a change made in the first.
  function setupSubscriptions(func: () => () => void) {
    startSubscriptions = func

    if (waitingToStart) {
      waitingToStart = false
      // Deferred out of the current tick: setup happens while the module graph
      // is still evaluating, and the subscribe functions touch sibling modules'
      // bindings that may not be initialised yet.
      setTimeout(() => startListeningToSubscriptions(), 0)
    }
  }

  function startListeningToSubscriptions() {
    if (!startSubscriptions) {
      waitingToStart = true
      return
    }

    stopSubscriptions?.()
    stopSubscriptions = startSubscriptions()
  }

  function stopListeningToSubscriptions() {
    if (!stopSubscriptions) {
      console.warn(
        "We don't have a function to unsubscribe. make sure you return the unsubscribe function when using setupSubscriptions"
      )
    }

    stopSubscriptions?.()
  }

  return {
    startStoreSync,
    setupSubscriptions,
    startListeningToSubscriptions,
    stopListeningToSubscriptions,
  }
}

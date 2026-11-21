// Renderer entrypoint: boots the Vue 2.7 app inside the BrowserWindow.
//
// The preload script has already exposed `window.main` (the IPC bridge),
// `window.platformInfo` and `window.bksConfigSource` by the time this runs.
// Everything that talks to a database or the app db goes through the utility
// process over a MessagePort, which main hands to the preload and the preload
// forwards here with `window.postMessage`.

// Uint8Array hex/base64 methods (tests/init/setup.js loads the same set)
import 'core-js/actual/typed-array/from-base64'
import 'core-js/actual/typed-array/from-hex'
import 'core-js/actual/typed-array/to-base64'
import 'core-js/actual/typed-array/to-hex'
import '@/common/initializers/big_int_initializer'

import 'typeface-roboto/index.css'
import 'typeface-source-code-pro/index.css'
import 'xel/xel'
import '@/assets/styles/app.scss'

import _ from 'lodash'
import Vue from 'vue'
import PortalVue from 'portal-vue'
import VModal from 'vue-js-modal'
import VTooltip from 'v-tooltip'
import VueHotkey from 'v-hotkey'
import VueClipboard from 'vue-clipboard2'
import { VueKeyboardTrapDirectivePlugin } from '@pdanpdan/vue-keyboard-trap'
import TimeAgo from 'javascript-time-ago'
import en from 'javascript-time-ago/locale/en'
import { TabulatorFull } from 'tabulator-tables'

import rawLog from '@bksLogger'
import App from '@/App.vue'
import store from '@/store'
import { AppEventMixin } from '@/common/AppEvent'
import { UtilityConnection } from '@/lib/utility/UtilityConnection'
import AppEventHandler from '@/lib/events/AppEventHandler'
import { ThemeRenderer } from '@/lib/theme/ThemeRenderer'
import { VueElectronPlugin } from '@/lib/NativeWrapper'
import NotyPlugin from '@/plugins/NotyPlugin'
import ConfigPlugin from '@/plugins/ConfigPlugin'
import SettingsPlugin from '@/plugins/SettingsPlugin'
import BeekeeperPlugin from '@/plugins/BeekeeperPlugin'
import ProductTourPlugin from '@/plugins/ProductTourPlugin'
import WebPluginManager from '@/services/plugin/web/WebPluginManager'
import PluginStoreService from '@/services/plugin/web/PluginStoreService'

import ClipboardRangeModule from '@/plugins/ClipboardRangeModule'
import { CustomEditTriggerModule } from '@/plugins/CustomEditTriggerModule'
import { ForeignCacheTabulatorModule } from '@/plugins/ForeignCacheTabulatorModule'
import { HeaderSortTabulatorModule } from '@/plugins/HeaderSortTabulatorModule'
import { KeyListenerTabulatorModule } from '@/plugins/KeyListenerTabulatorModule'
import { PersistenceGuardTabulatorModule } from '@/plugins/PersistenceGuardTabulatorModule'

const log = rawLog.scope('renderer')

// --- logging ---------------------------------------------------------------
// Main resolves the level once (BKS_LOG_LEVEL, DEBUG, dev build) and ships it
// in platformInfo; the renderer can't read process.env itself.
const level = window.platformInfo?.logLevel
if (level) {
  rawLog.transports.console.level = level
  if (rawLog.transports.ipc) rawLog.transports.ipc.level = level
}

// --- lodash mixins -----------------------------------------------------------
// Used by camelCaseObjectKeys in src/common/utils.ts.
if (!_.deepMapKeys) {
  _.mixin({
    deepMapKeys(obj: object, fn: (value: any, key: string) => string) {
      const result = {}
      _.forOwn(obj, (rawValue: any, key: string) => {
        let value: any = rawValue
        if (_.isPlainObject(value)) {
          value = _.deepMapKeys(value, fn)
        } else if (_.isArray(value)) {
          value = value.map((item) => (_.isPlainObject(item) ? _.deepMapKeys(item, fn) : item))
        }
        result[fn(value, key)] = value
      })
      return result
    },
  })
}

// --- third-party registrations ---------------------------------------------
TimeAgo.addDefaultLocale(en)

TabulatorFull.registerModule([
  ClipboardRangeModule,
  CustomEditTriggerModule,
  ForeignCacheTabulatorModule,
  HeaderSortTabulatorModule,
  KeyListenerTabulatorModule,
  PersistenceGuardTabulatorModule,
] as any)

// --- utility process connection -------------------------------------------
// One UtilityConnection per window. Requests made before a port arrives are
// queued, and the first one asks main for ports. Main sends a fresh port (and
// session id) again whenever the utility process restarts.
const utility = new UtilityConnection()
Vue.prototype.$util = utility

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return
  const data = event.data
  if (!data || data.type !== 'port' || !event.ports?.length) return
  log.info('received utility port for session', data.sId)
  utility.setPort(event.ports[0], data.sId)
})

// --- Vue setup ---------------------------------------------------------------
Vue.config.devtools = !!window.platformInfo?.isDevelopment
Vue.config.productionTip = false

Vue.mixin(AppEventMixin)
Vue.use(PortalVue)
Vue.use(VModal)
// Tooltips that need markup opt in with `html: true`.
Vue.use(VTooltip, { defaultHtml: false })
Vue.use(VueHotkey)
Vue.use(VueClipboard)
Vue.use(VueKeyboardTrapDirectivePlugin as any, {})
Vue.use(NotyPlugin, {})
Vue.use(ConfigPlugin)
Vue.use(SettingsPlugin)
Vue.use(BeekeeperPlugin)
Vue.use(VueElectronPlugin)
Vue.use(ProductTourPlugin, { store, utility })

const app = new Vue({
  store,
  render: (h) => h(App),
})

// The root instance doubles as the app-wide event bus.
const bus = {
  emit: (event: string, ...args: any[]) => app.$emit(event, ...args),
  on: (event: string, listener: (...args: any[]) => void) => { app.$on(event, listener) },
  off: (event: string, listener: (...args: any[]) => void) => { app.$off(event, listener) },
}

const pluginManager = new WebPluginManager({
  utilityConnection: utility,
  pluginStore: new PluginStoreService(store, bus),
  appVersion: window.platformInfo?.appVersion,
  fileHelpers: window.main.fileHelpers,
  noty: Vue.prototype.$noty,
  confirm: (...args) => app.$confirm(...args),
})
Vue.prototype.$plugin = pluginManager
Vue.prototype.$bksPlugin = pluginManager
window.bksPlugin = pluginManager

const themeRenderer = new ThemeRenderer({ store, utility, bus })

async function initializePlugins() {
  store.commit('webPluginManagerStatus', 'initializing')
  try {
    await pluginManager.initialize()
    store.commit('webPluginManagerStatus', 'ready')
  } catch (e) {
    log.error('Plugin manager failed to initialize', e)
    store.commit('webPluginManagerStatus', 'failed-to-initialize')
  }
}

async function start() {
  // Settings feed most getters (theme, keymap, privacy mode...), so load them
  // before anything renders.
  try {
    await store.dispatch('settings/initializeSettings')
  } catch (e) {
    log.error('Failed to load settings', e)
  }

  try {
    await themeRenderer.initialize()
  } catch (e) {
    log.error('Failed to initialize the theme', e)
  }

  new AppEventHandler(app).registerCallbacks()
  app.$mount('#app')

  try {
    await store.dispatch('initRootStates')
  } catch (e) {
    log.error('Failed to initialize the app state', e)
    Vue.prototype.$noty.error(`Startup error: ${e?.message ?? e}`)
  } finally {
    store.commit('storeInitialized', true)
  }

  // Plugins load in the background; their views show their own status.
  initializePlugins()
}

start().catch((e) => log.error('Renderer failed to start', e))

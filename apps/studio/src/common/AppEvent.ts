import Vue from "vue"
import rawLog from '@bksLogger'

const log = rawLog.scope('AppEvent')

export enum AppEvent {
  menuClick = 'menu-click',
  settingsChanged = "sc-refresh",
  newTab = 'nt',
  /** Create a new custom tab. First argument is `TransportOpenTab`. */
  newCustomTab = 'nct',
  closeTab = 'ct',
  closeAllTabs = 'close_all_tabs',
  reconnect = 'rc',
  disconnect = 'dc',
  beekeeperAdded = 'bkadd',
  openExternally = 'oe',
  togglePrimarySidebar = 'ts',
  toggleSecondarySidebar = 'toggleSecondarySidebar',
  selectSecondarySidebarTab = 'selectSecondarySidebarTab',
  beginExport = 'be',
  beginImport = 'beginImport',
  createTable = 'new_table',
  createTableFromFile = 'new_table_from_file',
  openTableProperties = 'loadTableProperties',
  loadTable = 'loadTable',
  loadSelectTop = 'loadSelectTop',
  quickSearch = 'quickSearch',
  promptQueryExport = 'q_export',
  promptSqlFilesImport = 'q_files_import',
  promptConnectionFilesImport = 'c_files_import',
  openCreateCollectionModal = 'create_collection_modal',
  openAddFieldModal = 'add_field_modal',
  hideEntity = 'hideEntity',
  hideSchema = 'hideSchema',
  toggleHideEntity = 'toggleHideEntity',
  toggleHideSchema = 'toggleHideSchema',
  exportTables = 'exportTables',
  setDatabaseElementName = 'setDatabaseElementName',
  deleteDatabaseElement = 'deleteDatabaseElement',
  dropDatabaseElement = 'dropDatabaseElement',
  duplicateDatabaseTable = 'duplicateDatabaseTable',
  backupDatabase = 'backupDatabase',
  restoreDatabase = 'restoreDatabase',
  toggleExpandTableList = 'toggleExpandTableList',
  togglePinTableList = 'togglePinTableList',
  dropzoneEnter = 'dropzoneEnter',
  dropzoneDrop = 'dropzoneDrop',
  createConfirmModal = 'createConfirmModal',
  showConfirmModal = 'showConfirmModal',
  toggleBeta = 'toggleBeta',
  switchUserKeymap = 'switchUserKeymap',
  openPluginManager = 'openPluginManager',
  openKeyboardShortcuts = 'openKeyboardShortcuts',
  openThemePlayground = 'openThemePlayground',
  openAppearanceModal = 'openAppearanceModal',
  themeFileChanged = 'themeFileChanged',
  updateJsonViewerSidebar = 'updateJsonViewerSidebar',
  jsonViewerSidebarExpandPath = 'jsonViewerSidebarExpandPath',
  jsonViewerSidebarValueChange = 'jsonViewerSidebarValueChange',
  /** A tab is about to be switched. First argument is the tab. */
  switchingTab = 'switchingTab',
  /** A tab has been switched. First argument is the tab. */
  switchedTab = 'switchedTab',
  /** A tab is about to be closed. First argument is the tab. */
  closingTab = 'closingTab',
  /** Main asks the renderer's window close listeners. Answered with `windowCloseResponse`. */
  windowClose = 'windowClose',
  /** First argument is whether a listener prevented the close. */
  windowCloseResponse = 'windowCloseResponse',
  /** Arguments are the event type and how many listeners the renderer has for it. */
  windowListenerCount = 'windowListenerCount',
  simulatePlatform = 'simulatePlatform',
  updatePin = 'updatePin',
  /** The theme has been changed. */
  changedTheme = 'changedTheme',
  /** A plugin menu item was clicked in the native/client menu under the tools. */
  pluginMenuClicked = 'pluginMenuClicked',
  /** The database connection was lost unexpectedly. */
  connectionLost = 'connectionLost',
  /** Open query edit history on a new / existing query tab.
   * @example
   * this.trigger(AppEvent.openQueryEditHistory, savedQueryId);
   **/
  openQueryEditHistory = 'openQueryEditHistory',
  /** Paste clipboard contents as new rows in the active table's Data tab. */
  pasteAsNewRows = 'pasteAsNewRows',
  /** Open a modal to move a connection or a saved query to a folder
   * @example
   * this.trigger(AppEvent.openMoveFileModal, {
   *   type: "connection",
   *   value: this.config, // the connection config
   * });
   **/
  openMoveFileModal = 'openMoveFileModal',
  /** Open a modal to move a folder to another folder
   * @example
   * this.trigger(AppEvent.openMoveFolderModal, {
   *   type: "connectionFolder",
   *   value: item, // the folder
   * });
   **/
  openMoveFolderModal = 'openMoveFolderModal',
  /** Open the connection type picker. Do not call this directly. Please use `this.$promptConnectionType()`. */
  openConnectionTypePickerModal = 'openConnectionTypePickerModal',
  /** Vim's `:w`. Broadcast, so only the active tab should act on it. */
  vimWrite = 'vimWrite',
  /** Vim's `:x` and `:wq`. Broadcast, so only the active tab should act. */
  vimWriteQuit = 'vimWriteQuit',
}

export interface RootBinding {
  event: string
  handler(arg: any): void
}


export const AppEventMixin = Vue.extend({
  methods:  {
    registerHandlers(bindings: RootBinding[]) {
      bindings.forEach(({ event, handler }) => {
        this.$root.$on(event, handler)
      })
    },
    unregisterHandlers(bindings: RootBinding[]) {
      bindings.forEach(({ event, handler }) => {
        this.$root.$off(event, handler)
      })
    },
    trigger(event: AppEvent, ...args: any) {
      log.debug('trigger', event, args)
      this.$root.$emit(event.toString(), ...args)
    }
  }

})

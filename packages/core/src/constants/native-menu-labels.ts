export const NATIVE_MENU_LABELS = {
  roleAbout: 'About {appName}',
  roleAboutGeneric: 'About',
  roleServices: 'Services',
  roleHide: 'Hide {appName}',
  roleHideOthers: 'Hide Others',
  roleUnhide: 'Show All',
  roleQuit: 'Quit {appName}',
  roleQuitGeneric: 'Quit',
  roleExit: 'Exit',
  roleUndo: 'Undo',
  roleRedo: 'Redo',
  roleCut: 'Cut',
  roleCopy: 'Copy',
  rolePaste: 'Paste',
  rolePasteAndMatchStyle: 'Paste without formatting',
  roleSelectAll: 'Select All',
  roleReload: 'Reload',
  roleForceReload: 'Force Reload',
  roleToggleDevTools: 'Toggle Developer Tools',
  roleResetZoom: 'Actual Size',
  roleZoomIn: 'Zoom In',
  roleZoomOut: 'Zoom Out',
  roleToggleFullScreen: 'Toggle Full Screen',
  roleMinimize: 'Minimize',
  roleZoom: 'Zoom',
  roleFront: 'Bring All to Front',
  roleCloseWindow: 'Close Window',
  roleClose: 'Close',

  menuFile: 'File',
  menuEdit: 'Edit',
  menuView: 'View',
  menuTerminal: 'Terminal',
  menuWindow: 'Window',
  menuHelp: 'Help',

  recentBrain: 'Recent brain',
  recentFiles: 'Recent files',
  noRecentBrains: 'No recent brains',
  unnamedBrain: 'Unnamed brain',
  noRecentFiles: 'No recent files',
  clearMenu: 'Clear menu',
  simulateOffline: 'Simulate Offline',

  addToDictionary: 'Add to Dictionary',
  spellingChangeRefused: "Couldn't change spell checking. Try again.",
  spellingChangeUnconfirmed: 'Could not confirm the change. Check the page before trying again.',
  disableSpellCheck: 'Disable Spell Check',
  enableSpellCheck: 'Enable Spell Check',
  lookUpWord: 'Look Up "{word}"',
  searchWithGoogle: 'Search with Google',
  viewInSourceMarkdown: 'View in Source Markdown',

  showInExplorer: 'Show in Explorer',
  openInFileManager: 'Open in file manager',
  openInDefaultApp: 'Open in default app',
  copyLink: 'Copy link',
  updateQuitPostponed: 'Quit postponed',
  updateRetryQuit: 'Try quitting again',
  updateQuitRecoveryHeld:
    'Quitting may install a downloaded update. Cloud sync still has unsaved edits. Restore access to local storage before trying to quit again.',
  updateQuitDrainIncomplete:
    "Quitting may install a downloaded update. Cloud sync shutdown couldn't be verified. Open Settings → Startup and background to check its status. A newer or unverifiable process can keep quitting blocked; resolve that problem before trying again.",
  updateKeepOpen: 'Keep OpenKnowledge open',
  updateSettingsUnreadable:
    "Automatic updates are paused until this device's settings file can be read.",
  updateReadyTitle: 'Update Ready',
  updateReadyMessage: 'OpenKnowledge {version} is downloaded and ready.',
  updateReadyDetail:
    'Quit and restart now to install it, or it installs the next time you quit OpenKnowledge.',
  updateReadyDetailLinux:
    "Quit and restart to install it. You'll be asked for your password to authorize the install. Quitting without restarting doesn't install it.",
  updateReadyQuitAndRestart: 'Quit and Restart',
  updateReadyLater: 'Later',
  updateInstallingDetail: 'OpenKnowledge is already restarting to install it.',
  updateDownloadedTitle: 'Update Downloaded',
  updateDownloadedMessage: 'OpenKnowledge {version} was downloaded.',
  updateDownloadedDetail:
    "It may install the next time you quit OpenKnowledge. If it doesn't, download the latest build from {releasesUrl}.",
  updateDownloadedDetailLinux: 'To install it, download the latest build from {releasesUrl}.',
  updateWaitingForAgentsTitle: 'Update Waiting for Agents',
  updateWaitingForAgentsMessage: 'OpenKnowledge {version} installs when your agents finish.',
  updateWaitingForAgentsDetail:
    'Some agent chats are still running. Answer any that need you in OpenKnowledge, or choose Relaunch now there to stop them and install.',
  chooseFolder: 'Choose folder',
  moveNeedsAttention: 'Move to cloud needs attention',
  moveFolderNotSyncing: "The brain was made, but this folder isn't syncing with it yet.",
  openInCloud: 'Open in cloud',
  reimportDatabaseTitle: 'This brain\u2019s database isn\u2019t on this computer',
  reimportDatabaseDetail:
    'OpenKnowledge keeps each brain\u2019s documents in a database on this computer ({databasePath}), and it can\u2019t find the one this folder was last opened with. This happens when a brain folder is copied or synced from another computer, or when that database was deleted.',
  reimportDatabaseRecovery:
    'Your Markdown files are unchanged. OpenKnowledge can rebuild the database from them. Anything that existed only in the missing database, such as edits that were never written to the files, can\u2019t be recovered.',
  reimportDatabaseConfirm: 'Re-import from Files',
  reimportDatabaseCancel: 'Cancel',
  ossConflict:
    'Quit OpenKnowledge-OSS completely, including the menu bar or tray icon, then reopen with the intended OK_CLOUD_ORIGIN.',
  ossDevice:
    'Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen to connect Cloud',
  ossDeviceLabel: 'Local brains only',
  ossNeedsStable:
    'Open OpenKnowledge Stable once to move your earlier data, then reopen OpenKnowledge-OSS.',
  retiredHomeHeldTitle: '{appName} can\u2019t finish updating yet',
  retiredHomeHeldDetail:
    'An earlier version of {appName} is still running, so the brains, comments and history on this computer can\u2019t move to this version yet. Nothing was moved. Close the AI tools that use {appName}, quit every other copy of {appName}, then open {appName} again. Still running:',
  retiredHomeFailedDetail:
    '{appName} couldn\u2019t move the brains, comments and history on this computer to this version ({code}). Nothing was lost. Close the AI tools that use {appName}, quit every other copy of {appName}, then open {appName} again.',
  ignoredConfigFolderTitle: 'Git ignores this brain\u2019s settings folder',
  ignoredConfigFolderDetail:
    'Line {line} of {gitignore} ({text}) was added by an early version of OpenKnowledge. It now hides the brain\u2019s shared settings folder from Git. Remove that line to share the settings.',
  linkDestinationFileMessage: 'Open \u201c{name}\u201d from {host}?',
  linkDestinationFolderMessage: 'Open the folder \u201c{name}\u201d from {host}?',
  linkDestinationUnrecognizedFileMessage: 'Open \u201c{name}\u201d from an unfamiliar location?',
  linkDestinationUnrecognizedFolderMessage:
    'Open the folder \u201c{name}\u201d from an unfamiliar location?',
  linkDestinationAlwaysOpen: 'Always open files and folders from {host}',
  linkDestinationOpenFile: 'Open file',
  linkDestinationOpenFolder: 'Open folder',
  linkDestinationCancel: 'Cancel',
  uploadFolderTitle: 'Upload this folder?',
  uploadFolderMessage: 'Add the files in this folder to \u201c{brainName}\u201d?',
  uploadFolderDetail:
    'The cloud brain is empty. All files in {folder}, including plain text, data files, source code and attachments, will upload and sync unless excluded. Files skipped by ignore rules, credentials files recognized by name (such as .env, .envrc and id_rsa), Git data and local OpenKnowledge state stay on this computer. OpenKnowledge leaves out folders such as node_modules and .worktrees, and agent-folder contents other than recognized skills. Skills in .claude/skills and .agents/skills, for example, upload with their scripts and data files and can include build outputs normally excluded elsewhere. Links to excluded files may not render. If a matching cloud file appears during setup, OpenKnowledge keeps both copies.',
  uploadFolderConfirm: 'Upload folder',
  uploadFolderCancel: 'Cancel',
  updateDownloadManually: 'Download Manually',
  updateUpToDateTitle: 'Up to Date',
  updateUpToDateMessage: "You're on the latest version of OpenKnowledge.",
  updateUpToDateDetail: 'OpenKnowledge {version} is the most current version available.',
  updateNotListedTitle: "Can't Confirm You're Up to Date",
  updateNotListedMessage: "OpenKnowledge can't tell whether a newer version is available.",
  updateNotListedDetail:
    'You have OpenKnowledge {version}. No {productName} release is listed among the newest releases. Choose Download Manually to get the latest version.',
  updateAvailableTitle: 'Update Available',
  updateAvailableMessage: 'OpenKnowledge {version} is available.',
  updateAvailableDetail:
    "It's downloading in the background. You'll be prompted to relaunch when the install is ready.",
  updateAvailableDetailManual:
    'Automatic updates are turned off, so OpenKnowledge will not download it. Download it from your app\'s download page, or turn on "Download and install updates automatically" in Settings > About & updates.',
  updateInactiveTitle: "Updates Aren't Available",
  updateInactiveMessage: "This copy of OpenKnowledge can't update itself.",
  updateInactiveDetail:
    "Development builds don't receive automatic updates. To update, pull the latest source or download the newest release from {releasesUrl}.",
  updateDownloadFailedTitle: "Couldn't Download the Update",
  updateDownloadFailedMessage: "OpenKnowledge {version} couldn't be downloaded.",
  updateDownloadFailedDetail: 'Try Check for updates… again in a few minutes.',
  updateRestartFailedTitle: "Couldn't Restart to Update",
  updateNoLongerReadyMessage: 'OpenKnowledge {version} is no longer ready to install.',
  updateNoLongerReadyDetail: 'Choose Check for Updates… to look for the latest version.',
  updateNotInstalledMessage: "OpenKnowledge {version} couldn't be installed yet.",
  updateNotInstalledRecoveryHeld:
    'Cloud sync has unsaved edits. Keep the background process running and restore access to local storage, then choose Check for Updates… to try again.',
  updateNotInstalledDrainIncomplete:
    "OpenKnowledge couldn't confirm that Cloud sync stopped, so the update hasn't started. Choose Check for Updates… to try again.",
  updateCheckFailedTitle: "Couldn't Check for Updates",
  updateCheckFailedMessage: "OpenKnowledge couldn't check for updates right now.",
  updateCheckFailedDetail: 'The update check failed. Try again in a moment.',
  updateCheckTimedOutDetail:
    'The update check took too long to respond. Check your connection and try again.',
  updateCheckRestartDetail:
    'OpenKnowledge is still waiting on the update server and will not check again until it restarts. Restart the app, or download the latest build from {releasesUrl}.',
  updateReplacedMessage: 'An update was installed.',
  updateReplacedDetail:
    'OpenKnowledge {installedVersion} is installed on disk, but this window is still running {runningVersion}. Restart to finish the upgrade.',
  updateReplacedRestart: 'Restart now',
  updateManualInstallMessage: "OpenKnowledge {version} couldn't install automatically",
  updateManualInstallReason:
    'Administrator authorization is not available in this session, so the update cannot be installed for you.',
  updateManualInstallRun: 'To install it manually, run this in a terminal:',
  updateManualInstallStays:
    'The downloaded update stays on disk until it is installed or replaced by a newer version. Relaunch restarts OpenKnowledge whether or not you have installed it yet.',
  updateManualInstallNotCopied:
    'The command was not copied. Type it into the terminal yourself rather than pasting, because the clipboard still holds whatever it held before.',
  updateManualInstallCopy: 'Copy Command',
  updateManualInstallRelaunch: 'Relaunch OpenKnowledge',
  updateManualInstallNotNow: 'Not Now',
  pickedNoFolderTitle: 'Couldn\u2019t open that folder',
  pickedNoFolderDetail:
    'The folder picker closed without choosing a folder. Try again, and select the folder in the list instead of typing its path.',
  pickedNoFileTitle: 'Couldn\u2019t open that file',
  pickedNoFileDetail:
    'The file picker closed without choosing a file. Try again, and select the file in the list instead of typing its path.',
} as const satisfies Record<string, string>;

export type NativeMenuLabelKey = keyof typeof NATIVE_MENU_LABELS;

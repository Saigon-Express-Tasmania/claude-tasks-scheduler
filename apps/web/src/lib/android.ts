// What only the Android app does. Loaded behind __IN_APP__, never on the website.
import { App } from '@capacitor/app'
import { SystemBars, SystemBarsStyle } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { toast } from 'sonner'

/** The only directory that other apps may read from, see file_paths.xml. */
const EXPORTS = { path: 'exports', directory: Directory.Cache }
const deleteExports = () => Filesystem.rmdir({ ...EXPORTS, recursive: true }).catch(() => {}) // usually there is none

export function start() {
  void deleteExports()
  void App.addListener('backButton', ({ canGoBack }) => {
    // What lies on top goes first. All of it already closes with Escape.
    if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    } else if (canGoBack) history.back()
    else void App.minimizeApp()
  })
}

/** From this version on, the page reaches behind the system bars. Before, Capacitor leaves them the dark background of the app. */
const EDGE_TO_EDGE = Number(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1]) >= 140

export const matchSystemBars = (theme: 'light' | 'dark') =>
  SystemBars.setStyle({ style: theme === 'light' && EDGE_TO_EDGE ? SystemBarsStyle.Light : SystemBarsStyle.Dark })

/** A WebView has no downloads. The share sheet can save the file or send it to another app. */
export async function shareFile(name: string, text: string) {
  try {
    await deleteExports()
    const { uri } = await Filesystem.writeFile({ ...EXPORTS, path: `${EXPORTS.path}/${name}`, data: text, encoding: Encoding.UTF8, recursive: true })
    await Share.share({ files: [uri] })
  } catch (error) {
    if ((error as Error).message !== 'Share canceled') toast.error('The file could not be exported.')
  }
}

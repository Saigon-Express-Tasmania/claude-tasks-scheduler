// Turns the icon of the website into the Android launcher icon, so there is one
// drawing for both. Vectors are enough, because every supported Android version
// (8 and later) has adaptive icons. Runs as part of `npm run android`.
import fs from 'node:fs'
import path from 'node:path'

const attributes = (tag: string): Record<string, string> => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]))

/** The corner points of a path made of straight lines. */
function points(data: string) {
  const found: [number, number][] = []
  let [x, y] = [0, 0]
  for (const [, command, rest] of data.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const numbers = (rest.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    const kind = command.toLowerCase()
    const keep = command === kind ? 1 : 0 // lower case continues from the last point
    if (!'mlhv'.includes(kind)) throw new Error(`The icon uses the path command “${command}”. Only M, L, H and V can be converted.`)
    while (numbers.length) {
      if (kind !== 'v') x = x * keep + numbers.shift()!
      if (kind !== 'h') y = y * keep + numbers.shift()!
      found.push([x, y])
    }
  }
  return found
}

/** The icon has to be a rect as the background and one group of stroked lines. Anything else fails instead of getting lost. */
export function convert(svg: string): Record<string, string> {
  const tags = [...svg.matchAll(/<([a-z]\w*)[^>]*>/gi)].map(([text, name]) => ({ tag: name, ...attributes(text) } as Record<string, string>))
  const [, background, group, ...lines] = tags
  const shape = tags.map(({ tag }) => tag).join(' ')
  if (!/^svg rect g( path)+$/.test(shape)) throw new Error(`The icon has to consist of svg, rect, g and paths, but has: ${shape}`)
  if (tags.some((tag) => tag.transform) || lines.some((line) => !line.stroke || line.fill)) throw new Error('The icon may only contain stroked lines without transformations.')

  const width = Number(group['stroke-width'])
  const all = lines.flatMap((line) => points(line.d))
  const range = (axis: 0 | 1) => [Math.min(...all.map((p) => p[axis])) - width / 2, Math.max(...all.map((p) => p[axis])) + width / 2]
  const [left, right] = range(0)
  const [top, bottom] = range(1)
  // 40 % of the canvas always fits the circle of 66 out of 108 dp that no launcher cuts off.
  const size = Math.ceil(Math.max(right - left, bottom - top) / 0.4)
  const note = '<!-- Generated from public/icons/icon.svg by scripts/icons.ts. Do not edit. -->'
  const xml = (body: string) => `<?xml version="1.0" encoding="utf-8"?>\n${note}\n${body}\n`
  return {
    'drawable/ic_launcher_foreground.xml': xml(`<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="${size}"
    android:viewportHeight="${size}">
    <group
        android:translateX="${(size - left - right) / 2}"
        android:translateY="${(size - top - bottom) / 2}">
${lines.map((line) => `        <path
            android:pathData="${line.d}"
            android:strokeColor="${line.stroke}"
            android:strokeWidth="${width}"
            android:strokeLineCap="${group['stroke-linecap'] ?? 'butt'}"
            android:strokeLineJoin="${group['stroke-linejoin'] ?? 'miter'}" />`).join('\n')}
    </group>
</vector>`),
    'values/ic_launcher_background.xml': xml(`<resources>
    <color name="ic_launcher_background">${background.fill}</color>
</resources>`),
    'mipmap-anydpi-v26/ic_launcher.xml': xml(`<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <!-- Only its shape is used, for launchers that colour all icons alike. -->
    <monochrome android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>`),
  }
}

export function writeIcons(web: string) {
  const files = convert(fs.readFileSync(path.join(web, 'public/icons/icon.svg'), 'utf8'))
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(web, 'android/app/src/main/res', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
}

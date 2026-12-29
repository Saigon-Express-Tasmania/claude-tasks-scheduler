import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** Paths such as src/app.ts belong to the computer, so there is nothing to open here. */
export const isWebLink = (href: string | undefined) => /^(https?:|mailto:)/i.test(href ?? '')

/** react-markdown does not render raw HTML, so results cannot inject markup. */
export default function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        a: ({ children, href }) => isWebLink(href) ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span title={href}>{children}</span>,
        // Remote images would tell third parties when a result is read.
        img: ({ alt, src }) => typeof src === 'string' && isWebLink(src) ? <a href={src} target="_blank" rel="noreferrer noopener">[Image: {alt || 'open'}]</a> : <span>[Image: {alt || src}]</span>,
      }}>{text}</ReactMarkdown>
    </div>
  )
}

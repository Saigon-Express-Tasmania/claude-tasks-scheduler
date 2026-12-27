import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** react-markdown does not render raw HTML, so results cannot inject markup. */
export default function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>,
        // Remote images would tell third parties when a result is read.
        img: ({ alt, src }) => <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer noopener">[Image: {alt || 'open'}]</a>,
      }}>{text}</ReactMarkdown>
    </div>
  )
}

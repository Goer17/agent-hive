import { isValidElement, memo, useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { Check, Copy, ImageOff } from "lucide-react";
import { copyText } from "../lib/clipboard";
import { normalizeTables, remarkPromoteInlineFractions } from "../lib/markdown";

interface MarkdownProps {
  text: string;
  className?: string;
}

/**
 * Renders message text strictly as GitHub-flavored Markdown.
 *
 * Raw HTML is not enabled (no rehype-raw), so agent-provided HTML stays inert
 * and is treated as text. Links are sanitized by react-markdown's default URL
 * transform, which rejects javascript: and other unsafe protocols.
 */
export const Markdown = memo(function Markdown({ text, className }: MarkdownProps): React.JSX.Element {
  return (
    <div className={className ? `markdown-body ${className}` : "markdown-body"}>
      <ReactMarkdown
        remarkPlugins={[
          [remarkGfm, { singleTilde: false }],
          remarkCjkFriendly,
          remarkMath,
          remarkPromoteInlineFractions,
        ]}
        rehypePlugins={[rehypeKatex]}
        components={{ img: MarkdownImage, pre: MarkdownPre }}
      >
        {normalizeTables(text)}
      </ReactMarkdown>
    </div>
  );
});

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

function extractLanguage(node: ReactNode): string | null {
  const child = Array.isArray(node) ? node[0] : node;
  if (!isValidElement<{ className?: string }>(child)) return null;
  const className = child.props.className ?? "";
  const match = /language-([\w+-]+)/.exec(className);
  return match?.[1] ?? null;
}

function MarkdownPre({
  children,
  ...props
}: React.ComponentPropsWithoutRef<"pre">): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const rawCode = extractText(children).replace(/\n$/, "");
  const language = extractLanguage(children);

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-toolbar">
        <span className="markdown-code-lang">{language || "code"}</span>
        <button
          type="button"
          className={`markdown-code-copy${copied ? " is-copied" : ""}`}
          aria-label="Copy code snippet"
          title="Copy code"
          onClick={() => {
            void copyText(rawCode).then((ok) => {
              if (ok) setCopied(true);
            });
          }}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre {...props}>{children}</pre>
    </div>
  );
}

function MarkdownImage({
  src,
  alt,
  title,
}: React.ComponentPropsWithoutRef<"img">): React.JSX.Element {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed || !src) {
    return (
      <span
        className="markdown-image-fallback"
        role="img"
        aria-label={alt ? `${alt}（图片无法加载）` : "图片无法加载"}
        title="图片无法加载"
      >
        <ImageOff size={14} aria-hidden="true" />
      </span>
    );
  }

  return (
    <img
      className="markdown-image"
      src={src}
      alt=""
      aria-label={alt || undefined}
      title={title}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import json from 'highlight.js/lib/languages/json';
import yaml from 'highlight.js/lib/languages/yaml';
import bash from 'highlight.js/lib/languages/bash';
import powershell from 'highlight.js/lib/languages/powershell';
import sql from 'highlight.js/lib/languages/sql';
import plaintext from 'highlight.js/lib/languages/plaintext';
import { useTranslation } from 'react-i18next';
import { validLink } from '../../../packages/shared/src/content.js';

const grammars = {
  javascript,
  typescript,
  python,
  xml,
  css,
  json,
  yaml,
  bash,
  powershell,
  sql,
  plaintext,
};
for (const [name, grammar] of Object.entries(grammars)) hljs.registerLanguage(name, grammar);
export function Code({ value, language = 'auto' }: { value: string; language?: string }) {
  const { t } = useTranslation();
  const [wrap, setWrap] = useState(false);
  const safeValue = value.length > 80_000 ? value.slice(0, 80_000) : value;
  const named = hljs.getLanguage(language) ? language : undefined;
  const highlighted =
    safeValue.length > 20_000
      ? undefined
      : named
        ? hljs.highlight(safeValue, { language: named, ignoreIllegals: true })
        : hljs.highlightAuto(safeValue);
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{named ?? highlighted?.language ?? t('code')}</span>
        <label>
          <input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />{' '}
          {t('wrap')}
        </label>
      </div>
      <pre className={wrap ? 'wrap' : ''}>
        <span className="line-count" aria-hidden="true">
          {Array.from({ length: value.split('\n').length }, (_, i) => i + 1).join('\n')}
        </span>
        {highlighted !== undefined && safeValue === value ? (
          <code dangerouslySetInnerHTML={{ __html: highlighted.value }} />
        ) : (
          <code>{value}</code>
        )}
      </pre>
    </div>
  );
}
export default function Markdown({ content }: { content: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (validLink(url) ? url : '')}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ children, href }) =>
            href && validLink(href) ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          input: () => null,
          pre: ({ children }) => <>{children}</>,
          code: ({ children, className }) =>
            className?.startsWith('language-') ? (
              <Code value={String(children).replace(/\n$/, '')} language={className.slice(9)} />
            ) : String(children).includes('\n') ? (
              <Code value={String(children).replace(/\n$/, '')} language="plaintext" />
            ) : (
              <code>{children}</code>
            ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

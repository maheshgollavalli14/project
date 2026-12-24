import React from 'react';

const SYMBOLS: [RegExp, string][] = [
  [/\\le\b/g, '≤'],
  [/\\ge\b/g, '≥'],
  [/\\dots\b/g, '…'],
  [/\\log\b/g, 'log'],
  [/\\times\b/g, '×'],
  [/\\/g, ''],
];
const formula = (text: string) =>
  SYMBOLS.reduce((t, [pattern, symbol]) => t.replace(pattern, symbol), text)
    .split(/(_\w|\^\w|\^\{[^}]*\})/)
    .map((part, i) => {
      if (part.startsWith('_')) return <sub key={i}>{part.slice(1)}</sub>;
      if (part.startsWith('^')) return <sup key={i}>{part.slice(1).replace(/[{}]/g, '')}</sup>;
      return part;
    });

const inline = (text: string) =>
  text.split(/(`[^`]+`|\*\*[^*]+\*\*|\$[^$]+\$)/).map((part, i) => {
    if (part.startsWith('`') && part.length > 2)
      return (
        <code key={i} className="px-1 py-0.5 rounded bg-[#141738] text-purple-200 font-mono text-[0.92em]">
          {part.slice(1, -1)}
        </code>
      );
    if (part.startsWith('**') && part.length > 4) return <strong key={i} className="text-white">{part.slice(2, -2)}</strong>;
    if (part.startsWith('$') && part.length > 2) return <span key={i} className="font-mono text-purple-200">{formula(part.slice(1, -1))}</span>;
    return part;
  });

/** Shows a problem statement: headings, lists, code, bold and simple formulas. Never renders raw HTML. */
export const ProblemText: React.FC<{ text: string }> = ({ text }) => (
  <>
    {text.split(/(```[\s\S]*?```)/).map((block, b) =>
      block.startsWith('```') ? (
        <pre key={b} className="my-3 p-3 rounded-xl bg-[#080918] border border-purple-500/15 overflow-x-auto font-mono text-xs text-slate-200">
          {block.replace(/^```\w*\n?/, '').replace(/\n?```$/, '')}
        </pre>
      ) : (
        block.split('\n').map((line, i) => {
          const key = `${b}-${i}`;
          if (/^#{1,6} /.test(line)) return <h3 key={key} className="mt-4 mb-1 font-bold text-white">{inline(line.replace(/^#+ /, ''))}</h3>;
          if (/^[*-] /.test(line)) return <div key={key} className="pl-4 -indent-3">• {inline(line.slice(2))}</div>;
          return line.trim() ? <p key={key}>{inline(line)}</p> : <div key={key} className="h-2" />;
        })
      )
    )}
  </>
);

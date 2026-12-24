import React from 'react';
import { Loader2 } from 'lucide-react';

/** Small notice shown while code waits in the judge queue */
export const JudgeStatus: React.FC<{ text: string | null }> = ({ text }) =>
  text ? (
    <div
      role="status"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-[#12142d] border border-purple-500/40 text-purple-100 text-xs shadow-2xl"
    >
      <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
      {text}
    </div>
  ) : null;

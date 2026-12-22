import { ChevronDown } from 'lucide-react';

export default function PageGuide({ purpose, how }: { purpose: string; how: string }) {
  return (
    <details className="group mb-4 min-w-0 rounded-lg border border-white/15 bg-white/[0.03] text-sm print:hidden">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-3 font-semibold text-slate-200 hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-titan-cyan [&::-webkit-details-marker]:hidden">
        <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-titan-cyan group-open:rotate-180" />
        <span>Guide de cette page</span>
      </summary>
      <dl className="grid gap-x-6 gap-y-2 border-t border-white/10 px-3 py-3 leading-relaxed sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div>
          <dt className="font-semibold text-white">Esprit</dt>
          <dd className="text-slate-300">{purpose}</dd>
        </div>
        <div>
          <dt className="font-semibold text-white">Fonctionnement</dt>
          <dd className="text-slate-300">{how}</dd>
        </div>
      </dl>
    </details>
  );
}

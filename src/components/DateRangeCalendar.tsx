import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * Small month calendar for the capture-date filter. Days with photos are
 * highlighted (with the number of frames on hover), so it doubles as a map of
 * observing nights. First tap picks one day; a second tap extends it into a
 * range; a third starts again. Dates are UTC "YYYY-MM-DD", like the filter.
 */
interface Props {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
  /** Frames per capture day ("YYYY-MM-DD" -> count). */
  captureDays: Map<string, number>;
}

const MONTHS = ['Gener', 'Febrer', 'Març', 'Abril', 'Maig', 'Juny', 'Juliol', 'Agost', 'Setembre', 'Octubre', 'Novembre', 'Desembre'];
const WEEKDAYS = ['Dl', 'Dt', 'Dc', 'Dj', 'Dv', 'Ds', 'Dg'];

const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;
const todayKey = () => new Date().toISOString().slice(0, 10);
const addDays = (key: string, days: number) => {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
export const formatDay = (key: string) => (key ? `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)}` : '');

export const DateRangeCalendar: React.FC<Props> = ({ from, to, onChange, captureDays }) => {
  const latestCapture = useMemo(() => {
    let max = '';
    for (const k of captureDays.keys()) if (k > max) max = k;
    return max;
  }, [captureDays]);

  // Month shown: the selected range, else the latest night with photos, else today.
  const startKey = to || from || latestCapture || todayKey();
  const [view, setView] = useState({ y: Number(startKey.slice(0, 4)), m: Number(startKey.slice(5, 7)) - 1 });
  // true once the first day of a range has been tapped and we wait for the second
  const [pickingEnd, setPickingEnd] = useState(false);

  const maxCount = useMemo(() => Math.max(1, ...captureDays.values()), [captureDays]);
  const monthFrames = useMemo(() => {
    const prefix = `${view.y}-${pad(view.m + 1)}-`;
    let n = 0;
    for (const [k, c] of captureDays) if (k.startsWith(prefix)) n += c;
    return n;
  }, [captureDays, view]);

  const shiftMonth = (delta: number) => {
    setView(v => {
      const m = v.m + delta;
      return { y: v.y + Math.floor(m / 12), m: ((m % 12) + 12) % 12 };
    });
  };

  const jumpTo = (key: string) => setView({ y: Number(key.slice(0, 4)), m: Number(key.slice(5, 7)) - 1 });

  const pick = (key: string) => {
    if (!pickingEnd || !from) {
      onChange(key, key);
      setPickingEnd(true);
    } else {
      if (key < from) onChange(key, to || from);
      else onChange(from, key);
      setPickingEnd(false);
    }
  };

  const setRange = (a: string, b: string) => {
    onChange(a, b);
    setPickingEnd(false);
    if (b || a) jumpTo(b || a);
  };

  // Monday-first grid
  const firstWeekday = (new Date(Date.UTC(view.y, view.m, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: firstWeekday }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1)
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  const lo = from && to && from > to ? to : from;
  const hi = from && to && from > to ? from : to;
  const today = todayKey();

  const quick = 'px-2 py-1 rounded border border-slate-700 bg-[#0D1117] text-[11px] text-slate-300 hover:border-blue-500 hover:text-white transition';

  return (
    <div className="rounded-md border border-slate-700 bg-[#0D1117] p-2 select-none">
      <div className="flex items-center justify-between mb-1.5">
        <button type="button" onClick={() => shiftMonth(-1)} className="p-1.5 rounded hover:bg-slate-800 text-slate-300" aria-label="Mes anterior">
          <ChevronLeft className="w-4 h-4" />
        </button>
        <div className="text-xs text-slate-200 font-medium text-center">
          {MONTHS[view.m]} {view.y}
          <div className="text-[10px] text-slate-500 font-normal">
            {monthFrames > 0 ? `${monthFrames} fotos aquest mes` : 'Cap foto aquest mes'}
          </div>
        </div>
        <button type="button" onClick={() => shiftMonth(1)} className="p-1.5 rounded hover:bg-slate-800 text-slate-300" aria-label="Mes següent">
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-0.5 text-center">
        {WEEKDAYS.map(w => (
          <div key={w} className="text-[10px] text-slate-500 py-0.5">{w}</div>
        ))}
        {cells.map((d, i) => {
          if (d === null) return <div key={`e${i}`} />;
          const key = dayKey(view.y, view.m, d);
          const count = captureDays.get(key) || 0;
          const isEdge = key === lo || key === hi;
          const inRange = lo && hi && key > lo && key < hi;
          // Days with photos get a blue tint that deepens with the number of frames
          const alpha = count ? 0.25 + 0.55 * Math.min(1, count / maxCount) : 0;
          return (
            <button
              key={key}
              type="button"
              data-day={key}
              onClick={() => pick(key)}
              title={count ? `${formatDay(key)}: ${count} fotos` : formatDay(key)}
              className={`relative h-8 rounded text-[11px] font-mono transition ${
                isEdge
                  ? 'bg-blue-600 text-white font-semibold ring-2 ring-white/80'
                  : inRange
                    ? 'bg-sky-400/40 text-white ring-1 ring-sky-300'
                    : count
                      ? 'text-white hover:ring-1 hover:ring-blue-400'
                      : 'text-slate-500 hover:bg-slate-800'
              } ${key === today && !isEdge ? 'ring-1 ring-slate-500' : ''}`}
              style={!isEdge && !inRange && count ? { backgroundColor: `rgba(59,130,246,${alpha})` } : undefined}
            >
              {d}
            </button>
          );
        })}
      </div>

      <div className="mt-2 text-[10px] text-slate-500">
        {pickingEnd ? 'Toca un altre dia per acabar el rang.' : 'Toca un dia; toca’n un altre per fer un rang. Els dies blaus tenen fotos.'}
      </div>

      <div className="mt-2 flex flex-wrap gap-1">
        {latestCapture && (
          <button type="button" className={quick} onClick={() => setRange(latestCapture, latestCapture)}>
            Última nit
          </button>
        )}
        {latestCapture && (
          <button type="button" className={quick} onClick={() => setRange(addDays(latestCapture, -6), latestCapture)}>
            Última setmana
          </button>
        )}
        <button type="button" className={quick} onClick={() => setRange(addDays(today, -29), today)}>
          Últims 30 dies
        </button>
        <button type="button" className={quick} onClick={() => setRange(`${today.slice(0, 4)}-01-01`, today)}>
          Aquest any
        </button>
        {(from || to) && (
          <button type="button" className={`${quick} text-red-300`} onClick={() => setRange('', '')}>
            Totes les dates
          </button>
        )}
      </div>
    </div>
  );
};

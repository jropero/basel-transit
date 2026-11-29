import { Fragment, useCallback, useEffect, useState } from 'react';
import AccessMark, { Diverted, QuayMark } from './Access.tsx';
import Alerts, { AlertMark } from './Alerts.tsx';
import AppBar from './AppBar.tsx';
import { Icon } from './icons.tsx';
import RefreshBar, { REFRESH_MS } from './RefreshBar.tsx';
import { useNow } from './useNow.ts';
import {
  hhmm,
  loadRoutes,
  loadStops,
  nearbyStops,
  ojpCached,
  parseSituations,
  parseTrips,
  rememberDoc,
  saveRoutes,
  searchStops,
  short,
  tripBody,
  type Route,
  type NearStop,
  type Situation,
  type Stop,
  type Trip,
} from './ojp.ts';

type Field = 'from' | 'to';

function planStatus(offlineSince: Date | null, count: number) {
  if (offlineSince) {
    return count
      ? `offline · from ${hhmm(offlineSince)}`
      : 'offline · no cached connections left';
  }
  return count ? `updated ${hhmm(new Date())}` : 'no connections found';
}

function nearStatus(stops: NearStop[], offline: boolean) {
  if (!stops.length)
    return offline ? 'offline · no known stops within 1 km' : 'no stops within 1 km';
  const dist = stops[0].dist === undefined ? '' : ` (${stops[0].dist} m)`;
  return `${offline ? 'offline · ' : ''}nearest: ${short(stops[0].name)}${dist}`;
}

function changesLabel(transfers: number) {
  if (transfers === 0) return 'direct';
  return `${transfers} change${transfers > 1 ? 's' : ''}`;
}

const rideOf = (t: Trip) => t.legs.find(l => l.kind === 'ride');

const startOf = (t: Trip) => {
  const ride = rideOf(t);
  if (ride?.kind === 'ride') return { at: ride.fromTime, place: short(ride.from) };
  return { at: t.start, place: '' };
};

// Seconds left, rounded up, as mm:ss; never negative.
const waitClock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
console.assert(
  waitClock(5 * 60_000 + 23_000) === '05:23' && waitClock(-1000) === '00:00',
  'waitClock',
);

// Pinned above the results: mm:ss to the selected trip's first vehicle, live every second.
function WaitCounter({ trip, now }: { trip: Trip | undefined; now: number }) {
  const start = trip ? startOf(trip) : null;
  if (!start) return null;
  const waitMs = start.at.getTime() - now;
  const clock = waitClock(waitMs);
  const label =
    waitMs > 0
      ? `until departure from ${start.place || 'the first stop'}`
      : 'departure time passed';
  return (
    <div className="wait" role="timer" aria-label={waitMs > 0 ? `${clock} ${label}` : label}>
      <span className="wait-clock">{clock}</span>
      <span className="wait-label">{label}</span>
    </div>
  );
}

export default function RoutePlanner({
  from: initialFrom,
  shown,
}: {
  from: Stop;
  shown: boolean;
}) {
  const saved = loadStops();
  const [ends, setEnds] = useState<Record<Field, Stop | null>>({ from: initialFrom, to: null });
  const [routes, setRoutes] = useState<Route[]>(loadRoutes);
  const [searching, setSearching] = useState<Field | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<NearStop[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [active, setActive] = useState<Route | null>(null);
  const [status, setStatus] = useState('');
  const [situations, setSituations] = useState<Situation[]>([]);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [openLeg, setOpenLeg] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  // The pane stays mounted: follow the stop picked on the departures pane.
  useEffect(() => {
    setEnds(e => (e.from?.ref === initialFrom.ref ? e : { ...e, from: initialFrom }));
  }, [initialFrom]);

  const activeFrom = active?.from;
  const activeTo = active?.to;

  const plan = useCallback(async (from: Stop | null, to: Stop | null) => {
    if (!from || !to) return;
    setActive({ from, to });
    setStatus('planning…');
    setLoading(true);
    try {
      const { doc, offlineSince } = await ojpCached(
        `trip:${from.ref}>${to.ref}`,
        tripBody(from, to),
      );
      rememberDoc(doc);
      let found = parseTrips(doc);
      // Offline the cached connections include ones that have already left.
      if (offlineSince) found = found.filter(t => t.start.getTime() > Date.now());
      setTrips(found);
      setSituations(parseSituations(doc));
      setStatus(planStatus(offlineSince, found.length));
    } catch (err) {
      setStatus(String(err));
    } finally {
      setLoading(false);
      setLoadedAt(Date.now());
    }
  }, []);

  // Re-plan 15s after the last load (manual or automatic); in the background just re-arm the timer.
  useEffect(() => {
    if (!shown || !activeFrom || !activeTo || loadedAt === null) return;
    const id = setTimeout(
      () => (document.hidden ? setLoadedAt(Date.now()) : void plan(activeFrom, activeTo)),
      REFRESH_MS,
    );
    return () => clearTimeout(id);
  }, [shown, loadedAt, activeFrom, activeTo, plan]);

  // Back online: re-plan immediately instead of waiting for the next tick.
  useEffect(() => {
    if (!shown || !activeFrom || !activeTo) return;
    const on = () => void plan(activeFrom, activeTo);
    window.addEventListener('online', on);
    return () => window.removeEventListener('online', on);
  }, [shown, activeFrom, activeTo, plan]);

  async function search(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    try {
      const { stops, status: note } = await searchStops(query);
      setResults(stops);
      if (note) setStatus(note);
    } catch (err) {
      setStatus(String(err));
    }
  }

  // Use the nearest stop as "from" right away; keep the nearby list open so another can be picked.
  async function fromNearMe() {
    setStatus('locating…');
    try {
      const { stops, offline } = await nearbyStops();
      setStatus(nearStatus(stops, offline));
      if (!stops.length) return;
      setEnds(e => ({ ...e, from: stops[0] }));
      setQuery('');
      setResults(stops);
      setSearching('from');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  }

  function pick(field: Field, stop: Stop) {
    setEnds(e => ({ ...e, [field]: stop }));
    setSearching(null);
    setResults([]);
    setQuery('');
  }

  function updateRoutes(next: Route[]) {
    setRoutes(next);
    saveRoutes(next);
  }

  function clear() {
    setEnds(e => ({ ...e, to: null }));
    setTrips([]);
    setSituations([]);
    setActive(null);
    setLoadedAt(null);
    setStatus('');
    setOpenLeg(null);
    setPicked(null);
  }

  const now = useNow(1000);
  const pickedTrip = trips.find(t => t.key === picked);

  const same = (r: Route) => r.from.ref === ends.from?.ref && r.to.ref === ends.to?.ref;
  const label = (r: Route) => `${short(r.from.name)} → ${short(r.to.name)}`;

  return (
    <>
      {shown && active && <RefreshBar at={loadedAt} loading={loading} />}
      {routes.length > 0 && (
        <ul className="results">
          {routes.map(r => (
            <li key={label(r)} className="tilt">
              <button
                className="saved-route"
                onClick={() => {
                  setEnds({ from: r.from, to: r.to });
                  void plan(r.from, r.to);
                }}
              >
                {label(r)}
              </button>
              <button
                className="btn"
                aria-label={`Delete ${label(r)}`}
                onClick={() => updateRoutes(routes.filter(x => x !== r))}
              >
                <Icon name="close" size={18} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {(['from', 'to'] as const).map(field => {
        const current = ends[field];
        const chips =
          current && !saved.some(s => s.ref === current.ref) ? [...saved, current] : saved;
        return (
          <div key={field} className="field">
            <span className="field-label">{field}</span>
            <nav className="chips">
              {chips.map(s => (
                <button
                  key={s.ref}
                  aria-current={s.ref === current?.ref}
                  onClick={() => pick(field, s)}
                >
                  {short(s.name)}
                </button>
              ))}
              <button
                aria-label={`Search ${field} stop`}
                aria-expanded={searching === field}
                onClick={() => setSearching(searching === field ? null : field)}
              >
                <Icon name="search" size={22} />
              </button>
            </nav>
            {searching === field && (
              <>
                <form onSubmit={search} className="search">
                  <input
                    type="text"
                    aria-label={`${field} stop name`}
                    placeholder="stop name"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                  />
                  <button type="submit" className="btn">
                    find
                  </button>
                </form>
                {results.length > 0 && (
                  <ul className="results">
                    {results.map(s => (
                      <li key={s.ref} className="tilt">
                        <span>
                          {s.name}
                          {s.dist !== undefined && <span className="dist"> {s.dist} m</span>}
                        </span>
                        <button className="btn" onClick={() => pick(field, s)}>
                          pick
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        );
      })}

      {shown && (
        <AppBar
          actions={[
            {
              icon: 'go',
              label: 'Go',
              disabled: !ends.from || !ends.to,
              onClick: () => plan(ends.from, ends.to),
            },
            {
              icon: 'swap',
              label: 'Swap from and to',
              text: 'swap',
              onClick: () => setEnds({ from: ends.to, to: ends.from }),
            },
            { icon: 'nearMe', label: 'Use nearest stop', text: 'near me', onClick: fromNearMe },
            {
              icon: 'star',
              label: 'Save route',
              text: 'save',
              disabled: !ends.from || !ends.to || routes.some(same),
              onClick: () => updateRoutes([...routes, { from: ends.from!, to: ends.to! }]),
            },
          ]}
          menu={[{ label: 'clear', onClick: clear }]}
        />
      )}

      <Alerts situations={situations} ids={trips.flatMap(t => t.alerts)} />

      <WaitCounter trip={pickedTrip} now={now} />

      {trips.map((t, i) => {
        const key = t.key;
        const selected = key === picked;
        return (
          <section key={key} className="trip">
            <button
              className="trip-head tilt"
              aria-pressed={selected}
              onClick={() => setPicked(selected ? null : key)}
            >
              {hhmm(t.start)} → {hhmm(t.end)}
              <AlertMark on={t.alerts.length > 0} />
              {t.legs.some(l => l.kind === 'ride' && l.cancelled) && (
                <span className="tag bad">
                  <Icon name="alert" size={12} /> cancelled leg
                </span>
              )}
              <span>
                {' '}
                · {t.minutes} min · {changesLabel(t.transfers)}
              </span>
            </button>
            {t.legs.map((l, j) =>
              l.kind === 'walk' ? (
                <p key={j} className="leg walk">
                  walk {l.minutes} min
                </p>
              ) : (
                <Fragment key={j}>
                  <button
                    className={l.cancelled ? 'leg cancelled tilt' : 'leg tilt'}
                    aria-expanded={openLeg === `${i}-${j}`}
                    onClick={() => setOpenLeg(openLeg === `${i}-${j}` ? null : `${i}-${j}`)}
                  >
                    <span className={`tile sm ${l.mode}`}>
                      <b>{l.line}</b>
                    </span>
                    <span>
                      {short(l.from)} <strong>{hhmm(l.fromTime)}</strong>
                      <AccessMark level={l.access} replacement={l.replacement} />
                      {l.delay > 0 && !l.cancelled && (
                        <span className="late"> +{l.delay}'</span>
                      )}
                      <Diverted on={l.deviation} />
                      {l.cancelled && <span className="tag bad">cancelled</span>}
                      {l.quay.planned && (
                        <>
                          {' '}
                          · <QuayMark quay={l.quay} />
                        </>
                      )}
                      <br />→ {short(l.alight)} {hhmm(l.alightTime)}
                    </span>
                  </button>
                  {openLeg === `${i}-${j}` && (
                    <ul className="route sm">
                      {l.stops.length ? (
                        l.stops.map((s, k) => (
                          <li key={k}>
                            {short(s.name)} {hhmm(s.time)}
                          </li>
                        ))
                      ) : (
                        <li>no intermediate stops</li>
                      )}
                    </ul>
                  )}
                </Fragment>
              ),
            )}
          </section>
        );
      })}

      {status && <p className="status">{status}</p>}
    </>
  );
}

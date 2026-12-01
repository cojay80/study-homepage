import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useRegisterSW } from 'virtual:pwa-register/react';

// The PWA only looked for a new version when the page was first loaded. On a
// phone the app is mostly resumed from the background rather than reloaded,
// so the kid could stay on an old build for days. This checks again whenever
// the app comes back to the foreground (and hourly while open).
//
// In autoUpdate mode a found update reloads the page, so checks are skipped
// while a quiz or game is in progress -- an update should never wipe out a
// half-finished problem. The next check on a calmer screen picks it up.
const BUSY_PATHS = [/^\/quiz\//, /^\/games\//, /^\/english-talk/];
const HOURLY = 60 * 60 * 1000;

const UpdateChecker = () => {
  const location = useLocation();
  const pathRef = useRef(location.pathname);
  useEffect(() => {
    pathRef.current = location.pathname;
  }, [location.pathname]);

  const registrationRef = useRef(null);

  useRegisterSW({
    immediate: true,
    onRegisteredSW(_url, registration) {
      registrationRef.current = registration || null;
    },
  });

  useEffect(() => {
    const check = () => {
      const reg = registrationRef.current;
      if (!reg || !navigator.onLine) return;
      if (BUSY_PATHS.some((re) => re.test(pathRef.current))) return;
      reg.update().catch(() => {});
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(check, HOURLY);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, []);

  return null;
};

export default UpdateChecker;

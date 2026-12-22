/**
 * Coalesce rapid calls; cancel pending work when its view is replaced.
 * @param {() => void} callback
 * @param {number} delay
 */
export function debounce(callback, delay) {
  let timer;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const flush = () => {
    if (timer === undefined) return;
    cancel();
    callback();
  };
  const schedule = () => {
    cancel();
    timer = setTimeout(flush, delay);
  };
  return { schedule, cancel, flush };
}

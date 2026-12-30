// Runtime display policy only. Backend duplicate links and action routing remain
// authoritative regardless of this flag. Fail closed until site settings arrive.
let enabled = false;
let exceptions = false;
export const exceptionsEnabled = () => exceptions;
const listeners = new Set();
/** @param {{featureFlags?:{duplicateDetection?:boolean,issueExceptions?:boolean}}|null|undefined} site */
export function setDuplicateUiSite(site) {
  const next =
    Boolean(site) && site?.featureFlags?.duplicateDetection !== false;
  const pilot = site?.featureFlags?.issueExceptions === true;
  if (next === enabled && exceptions === pilot) return;
  exceptions = pilot;
  enabled = next;
  for (const listener of listeners) listener();
}
export const duplicateUiEnabled = () => enabled;
/** @param {()=>void} listener */
export function onDuplicateUiChange(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

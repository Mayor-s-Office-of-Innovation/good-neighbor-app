/**
 * Keep the request ID through retries of the same contact and Site while the
 * form is open. The server checks the fingerprint and stores the saved IDs.
 * @param {HTMLFormElement} form
 * @param {string} siteId
 * @param {Record<string, any>} values
 */
export function personRequestId(form, siteId, values) {
  const input = JSON.stringify([siteId, values]);
  if (form.personCreateRequest?.input !== input)
    form.personCreateRequest = { input, id: crypto.randomUUID() };
  return form.personCreateRequest.id;
}

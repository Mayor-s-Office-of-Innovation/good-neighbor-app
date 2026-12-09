/** @param {string} phone */
export function isUsPhoneValid(phone) {
  if (!phone) return true;
  if (!/^\+?[\d ().-]+$/.test(phone)) return false;
  const digits = phone.replace(/\D/g, "");
  const national =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return (
    (!phone.startsWith("+") ||
      (digits.length === 11 && digits.startsWith("1"))) &&
    /^[2-9]\d{2}[2-9]\d{6}$/.test(national)
  );
}

// Strict PAN (Permanent Account Number) validation. Mirrors lib/pan.ts in the client, which every donation form
// uses, so a PAN the form accepts is never refused here.
//
// A PAN is exactly 10 characters, AAAAA9999A, in capitals with no spaces. The value is checked as sent:
// "abcpe 1234f" is refused, not tidied up (the forms only ever let a correctly typed PAN through).
//   1-3  letters (AAA-ZZZ series)
//   4    holder type: P person, C company, H HUF, F firm, A AOP, T trust, B BOI, L local authority,
//        J artificial juridical person, G government
//   5    letter (surname / name initial)
//   6-9  digits, 0001-9999 (never 0000)
//   10   letter (check character)
const PAN_REGEX = /^[A-Z]{3}[PCHFATBLJG][A-Z](?!0000)[0-9]{4}[A-Z]$/;

const PAN_MESSAGE = "Please enter a valid PAN number.";

// For storing a PAN that has already passed isValidPan: the value as a string, or "" when none was sent.
const cleanPan = (raw) => (raw == null ? "" : String(raw));

const isValidPan = (value) => typeof value === "string" && PAN_REGEX.test(value);

module.exports = { PAN_REGEX, PAN_MESSAGE, cleanPan, isValidPan };

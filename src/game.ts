// GEOKVALI P0-T3: თამაშის ფორმულები (სპეციფიკაცია: CR-003, CR-004, CR-005, CR-007)

export const EARTH_RADIUS_KM = 6371;

// CR-003: დამრგვალება უახლოეს მთელამდე, .5 — ზევით (x ≥ 0).
// 1e-9 იცავს ათწილადი რიცხვების უმნიშვნელო უზუსტობისგან (მაგ. 0.49999999999).
export function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5 + 1e-9);
}

// CR-004: დიდი წრის მანძილი კილომეტრებში (ჰავერსინუსი, R = 6371 კმ)
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

// CR-005: წლის სხვაობა. ძვ.წ. = უარყოფითი, წელი 0 არ არსებობს.
// სხვადასხვა ეპოქაში სხვაობა = |y1 − y2| − 1.
export function yearDiff(y1: number, y2: number): number {
  if (!Number.isInteger(y1) || !Number.isInteger(y2) || y1 === 0 || y2 === 0) {
    throw new Error("INVALID_YEAR");
  }
  const diff = Math.abs(y1 - y2);
  return Math.sign(y1) !== Math.sign(y2) ? diff - 1 : diff;
}

// CR-007: base_loss = round(10 × კმ) + წლის სხვაობა.
// თუ რესურსს წელი არ აქვს (null), წლის დანაკარგი 0-ია.
export function baseLoss(
  distanceKm: number,
  answerYear: number | null,
  correctYear: number | null
): { geoLoss: number; yearLoss: number; baseLoss: number } {
  const geoLoss = roundHalfUp(10 * distanceKm);
  const yearLoss = answerYear !== null && correctYear !== null ? yearDiff(answerYear, correctYear) : 0;
  return { geoLoss, yearLoss, baseLoss: geoLoss + yearLoss };
}

// CR-006: წლის დიაპაზონი −3000 ... მიმდინარე წელი (თბილისის დროით, UTC+4)
export function yearMax(now: Date = new Date()): number {
  return new Date(now.getTime() + 4 * 3600 * 1000).getUTCFullYear();
}
export const YEAR_MIN = -3000;

// სატესტო რაუნდის სწორი პასუხი (მხოლოდ P0 ტესტებისთვის, რეალური რესურსი არ არის)
export const TEST_ROUND = { lat: 41.6934, lng: 44.8015, year: 2000 };

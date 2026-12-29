// Inline scripts the root layout runs before first paint, with the storage keys
// they share with their components. They live outside "use client" modules on
// purpose: a server component importing a value from one gets a client
// reference instead of the string, so the script never ran.

export const THEME_STORAGE_KEY = "hackdex-theme";

/** Applies the stored theme, or the system preference when nothing is stored, without a flash. */
export const themeInitScript = `(function(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");var d=t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",d);}catch(e){}})();`;

/**
 * The event the fresh-look banner announces. Dismissal is stored per event, so
 * changing this (with the banner's copy) brings it back for the next milestone.
 */
const FRESH_LOOK_EVENT = "1m-downloads";
export const FRESH_LOOK_STORAGE_KEY = `hackdex:fresh-look-dismissed:${FRESH_LOOK_EVENT}`;

/** Marks <html> once the banner was dismissed, so the server-rendered banner never flashes (hack pages are static). */
export const freshLookInitScript = `(function(){try{if(localStorage.getItem("${FRESH_LOOK_STORAGE_KEY}")==="1")document.documentElement.setAttribute("data-fresh-look-dismissed","");}catch(e){}})();`;

/** When the pokeemerald-expansion 2026 Census takes responses: Dec 30, 7:22 AM MST until Jan 20, 00:00 UTC. */
const CENSUS_OPENS = "2026-12-30T14:22:00Z";
const CENSUS_CLOSES = "2027-01-20T00:00:00Z";
export const CENSUS_STORAGE_KEY = "hackdex:census-dismissed:pokeemerald-expansion-2026";

/**
 * Marks <html> while the census is open and this device hasn't dismissed its banner, which is hidden otherwise.
 * It runs in the browser because cached pages can't know the time, and before paint so nothing shifts.
 */
export const censusInitScript = `(function(){var n=Date.now();if(n<Date.parse("${CENSUS_OPENS}")||n>=Date.parse("${CENSUS_CLOSES}"))return;try{if(localStorage.getItem("${CENSUS_STORAGE_KEY}")==="1")return;}catch(e){}document.documentElement.setAttribute("data-census-open","");})();`;

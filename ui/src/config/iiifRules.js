/**
 * Configuration file for applying special rules when parsing IIIF manifests.
 * 
 * Some libraries have incorrect or offset folio/page numbering in their IIIF manifests.
 * This file allows us to define functions that map the library's incorrect label
 * to the correct edition label(s) at parse time, so the rest of the application
 * (Gallery, Editor, Image Loading) functions flawlessly with the correct labels.
 * 
 * Each key is the source identifier (e.g. "Ben 34").
 * The value is a function that takes the original IIIF label (and, as a second
 * argument, the 0-based position of the canvas in the manifest) and returns either:
 * - A string (the corrected label)
 * - An array of strings (if one image represents multiple folios, e.g. an opening spread)
 * - The original label if no changes are needed
 */

/**
 * For a manifest that labels no page ("-" on every canvas) but whose canvases run in
 * page order: names each canvas from its position alone.
 *
 * `firstFolioCanvas` is the 0-based position of the canvas that shows leaf
 * `firstLeaf`, recto; each further canvas is the next side. Canvases before it and
 * canvases past `lastLeaf` keep their label, which the alignment treats as "not a page".
 */
function pagesFromPosition({ firstFolioCanvas, firstLeaf, lastLeaf }) {
  return (label, index) => {
    if (typeof index !== 'number' || index < firstFolioCanvas) return label;
    const side = index - firstFolioCanvas;
    const leaf = firstLeaf + Math.floor(side / 2);
    if (leaf > lastLeaf) return label;
    return `${leaf}${side % 2 === 0 ? 'r' : 'v'}`;
  };
}

/**
 * For a manifest whose labels are the library's leaf numbers ("001r", or an opening
 * "005v-006r") while the transcription counts the leaves with another numbering, an
 * older one, that differs by a few leaves.
 *
 * `ranges` lists stretches of the library's leaf numbers (an opening counts by its
 * verso leaf) that were compared with the transcription on the images; inside a
 * stretch each leaf number is raised by `shift`. A label outside every stretch could
 * name the same folio as a shifted one, so it is marked as the library's own label
 * ("DIAMM 052r"): it stays visible, but names no folio of the transcription. So is a
 * label without a leaf number ("Titre", or the flyleaf "Ir", which the alignment
 * would otherwise read as the Roman numeral for leaf 1r).
 */
function shiftedLeaves({ ranges, mark = 'DIAMM' }) {
  const single = /^\s*0*(\d+)\s*([rv])\s*$/i;
  const shiftOf = leaf => ranges.find(r => leaf >= r.from && leaf <= r.to)?.shift;
  return (label) => {
    const spread = splitSpreadLabel(label);
    if (Array.isArray(spread)) {
      const verso = parseInt(spread[0], 10);
      const shift = shiftOf(verso);
      if (shift === undefined) return `${mark} ${String(label).trim()}`;
      return [`${verso + shift}v`, `${verso + 1 + shift}r`];
    }
    const m = single.exec(String(label));
    if (!m) return `${mark} ${String(label).trim()}`;
    const leaf = parseInt(m[1], 10);
    const shift = shiftOf(leaf);
    if (shift === undefined) return `${mark} ${String(label).trim()}`;
    return `${leaf + shift}${m[2].toLowerCase()}`;
  };
}

/**
 * For a manifest that labels no page, whose canvases each show an opening (the verso
 * of one leaf and the recto of the next) and that holds some openings twice.
 *
 * `runs` lists stretches of canvases (0-based positions, `from` to `to`) whose right
 * page is leaf `index - offset`, recto; the left page is the leaf before, verso.
 * `repeats` lists canvases that photograph the opening of the canvas before them a
 * second time: they keep their label, which the alignment treats as "not a page".
 * Canvases outside every run keep their label as well.
 */
function openingsFromPosition({ runs, repeats = [] }) {
  return (label, index) => {
    if (typeof index !== 'number' || repeats.includes(index)) return label;
    const run = runs.find(r => index >= r.from && index <= r.to);
    if (!run) return label;
    const recto = index - run.offset;
    return [`${recto - 1}v`, `${recto}r`];
  };
}

/**
 * Libraries whose image server refuses some size requests. The Image API's `full`
 * size means "the original", which a server may refuse: it then answers with an HTML
 * error page and the page shows no image. For a host listed here, `full` and `max`
 * become the best fit inside `maxEdge` x `maxEdge` pixels, and a width above
 * `maxEdge` is lowered to it (see `services/iiif/imageUrl.js`).
 *
 * Key: the host name of the image service. Checked 2026-11-03 on the service of the
 * Lübeck Stadtbibliothek: `full/1900,` and `full/!1800,1800` return an image;
 * `full/full`, `full/max` and `full/2000,` return an error page.
 */
export const iiifServerLimits = {
  "digital-stadtbibliothek.luebeck.de": { maxEdge: 1800 }
};

export const iiifParseRules = {
  // Darmstadt, digitisation 00006738 (colour; replaces the black-and-white Hs-868
  // manifest): every canvas is labelled "-". Compared on the images on 2026-11-03,
  // canvas 6 is leaf 2r (the page whose first line is the chapter list, "2" in the
  // top right corner); the black-and-white manifest has it at canvas 1.
  // 352 canvases: cover, flyleaves, 2r ... 172v, then the back flyleaves and cover.
  "Dar 868": pagesFromPosition({ firstFolioCanvas: 6, firstLeaf: 2, lastLeaf: 172 }),

  // Modena O.I.16, DIAMM openings "005v-006r". The transcription numbers the first
  // part (Kyrie and Gloria, its folios 5v to 14v) two leaves higher than DIAMM
  // (reported by the research assistant: under "5v" the viewer showed 7v). Compared
  // on the images on 2026-12-03: the Kyries of the transcription's 5v (lines 1, 3, 7)
  // are on DIAMM 003v; the incipit list of its 14r and the Kyrie of its 14v line 1 are
  // on DIAMM 012r and 012v. From the Sanctus part on the numberings agree: the
  // Sanctus of the transcription's 77r line 7 and 77v lines 3 and 8 are on DIAMM 077r
  // and 077v. Where between DIAMM 13 and 75 the two numberings meet was not checked
  // (no transcribed folio lies there), so those openings name no folio.
  "Mod 16": shiftedLeaves({ ranges: [{ from: 0, to: 12, shift: 2 }, { from: 76, to: Infinity, shift: 0 }] }),

  // Turin F.IV.18, DIAMM single pages "001r" (photographs of a fire-damaged book).
  // The transcription counts the leaves higher than DIAMM (reported: under "1r" the
  // viewer showed 3r). Compared on the images on 2026-12-03: +2 up to DIAMM 51
  // ("Lux fulgebit", the transcription's 10v line 1, is DIAMM 008v; "Puer natus" and
  // "Archangeli laetantur", 12v lines 6 and 10, are DIAMM 010v; "Suscepimus", 39r
  // line 2, is DIAMM 037r; "Confessio", 53v line 4, is DIAMM 051v) and +1 from DIAMM
  // 74 on ("Domine ne longe", 75v line 4, is DIAMM 074v; "Resurrexi", 87r line 1, is
  // DIAMM 086r; the Sanctus and Agnus of 116r lines 3 and 10 are DIAMM 115r; the
  // Kyries and the Sanctus "Deus fortis" of 165r are DIAMM 164r; the Gloria of 176r
  // is DIAMM 175r). DIAMM 52 to 73 were not checked (no transcribed folio lies there).
  // The transcription's 1r to 2r (first Sunday of Advent) have no DIAMM image: DIAMM
  // 001r already shows the second Sunday.
  "To 18": shiftedLeaves({ ranges: [{ from: 1, to: 51, shift: 2 }, { from: 74, to: Infinity, shift: 1 }] }),

  // Paris lat. 14452, Gallica: every canvas is labelled "NP" and each shows an
  // opening; some openings were photographed twice. Read on the images on 2026-12-03
  // (modern foliation in the top right corner): canvas 143 (Gallica view f144) shows
  // 138v and 139r, with the sequence "Salus aeterna" at line 9 of 139r as in the
  // transcription; canvases 160, 180 and 200 show 156r, 176r and 196r. Canvas 204
  // repeats 203 (199r), 225 repeats 224 (219r), 232 repeats 231 (225r) and 255
  // repeats 254 (247r); after each repeat the offset grows by one (checked on 205,
  // 207, 213, 215, 220 to 224, 226, 230, 233, 234, 240, 250 to 253 and 258). Canvases
  // before 143 (the gradual, not transcribed) and after 258 are not named.
  "Pa 14452": openingsFromPosition({
    runs: [
      { from: 143, to: 203, offset: 4 },
      { from: 205, to: 224, offset: 5 },
      { from: 226, to: 231, offset: 6 },
      { from: 233, to: 254, offset: 7 },
      { from: 256, to: 258, offset: 8 }
    ],
    repeats: [204, 225, 232, 255]
  }),

  "Ben 34": (label) => {
    // The library incorrectly labels spreads as Xv-Xr (e.g. 122v-122r)
    // But the image actually shows the opening of (X-1)v and Xr!
    const match = String(label).match(/(\d+)v-(\d+)r/i);
    if (match) {
        const vNum = parseInt(match[1], 10);
        const rNum = parseInt(match[2], 10);
        // If it's labeled 122v-122r, return 121v and 122r
        if (vNum === rNum) {
            return [`${vNum - 1}v`, `${rNum}r`];
        }
        // If it's correctly labeled 121v-122r, split it nicely
        if (vNum + 1 === rNum) {
            return [`${vNum}v`, `${rNum}r`];
        }
        // Fallback for any other spread format
        return [`${vNum}v`, `${rNum}r`];
    }
    return label;
  },

  "Tri 2254": (label) => {
    // Solesmes has faulty page counting, jumps from 331 to 334.
    // So starting from 334, the actual page is 2 less in the edition.
    const match = String(label).match(/(\d+)/);
    if (match) {
        const num = parseInt(match[1], 10);
        if (num >= 334) {
            return String(num - 2);
        }
    }
    return label;
  }
};

/**
 * Libraries that photograph an opening label the canvas with both pages:
 * "f. 017v - 018r", "010v-011r", "f. 037v - 038" (a bare number is a recto).
 * The canvas shows the verso of one leaf and the recto of the next, so it names
 * two folios. Anything else with a dash — "001v-001r", "10r-10v" — is left alone
 * for a source's own rule (see "Ben 34").
 */
const SPREAD = /^\s*(?:(?:f|fol)\.?\s*)?0*(\d+)\s*v\s*[-\u2013]\s*(?:(?:f|fol)\.?\s*)?0*(\d+)\s*r?\s*$/i;

export function splitSpreadLabel(label) {
    const m = SPREAD.exec(String(label));
    if (!m) return label;
    const verso = parseInt(m[1], 10);
    const recto = parseInt(m[2], 10);
    if (recto !== verso + 1) return label;
    return [`${verso}v`, `${recto}r`];
}

/** The label rule for a source: its own, else the general opening rule. */
export function labelRuleFor(source) {
    return iiifParseRules[source] || splitSpreadLabel;
}

import { applyMovement } from './inventory.js';
import { transaction } from './db.js';

// Sample data so you can see the system working. All names, quantities and costs are invented.

const ITEMS = [
  ['RAW-MED-27', 'Medium staple lint, 28 mm', 'Raw cotton', 'bale', 'Warehouse A', 200, 150, 640],
  ['RAW-LNG-32', 'Long staple lint, 32 mm', 'Raw cotton', 'bale', 'Warehouse A', 100, 190, 85],
  ['YRN-C30', 'Carded ring-spun yarn Ne 30/1', 'Yarn', 'kg', 'Yarn store', 2000, 3.1, 5400],
  ['YRN-K40', 'Combed ring-spun yarn Ne 40/1', 'Yarn', 'kg', 'Yarn store', 1500, 4.4, 1200],
  ['YRN-OE12', 'Open-end yarn Ne 12/1', 'Yarn', 'kg', 'Yarn store', 3000, 2.4, 8200],
  ['FAB-W120', 'Woven greige fabric, 120 gsm', 'Fabric', 'm', 'Fabric store', 5000, 1.2, 12400],
  ['FAB-J180', 'Knitted jersey, 180 gsm', 'Fabric', 'kg', 'Fabric store', 1000, 6.2, 300],
  ['BYP-OIL', 'Crude cottonseed oil', 'By-products', 'tonne', 'Tank farm', 10, 900, 26],
  ['BYP-MEAL', 'Cottonseed meal', 'By-products', 'tonne', 'Silo 2', 40, 280, 120],
  ['BYP-LINT', 'Cotton linters', 'By-products', 'bale', 'Warehouse B', 30, 95, 54],
  ['PKG-CONE', 'Paper cones for yarn', 'Packaging', 'pcs', 'Packing hall', 5000, 0.06, 18000],
  ['PKG-BAG', 'Polybags for fabric rolls', 'Packaging', 'pcs', 'Packing hall', 2000, 0.04, 1500],
  ['SPR-BELT', 'Spinning machine tapes', 'Spares & consumables', 'pcs', 'Spares room', 20, 7.5, 14],
];

// Items shown in the public catalogue in the demo. Real items are private until an admin lists them.
const LISTED = new Set(['RAW-MED-27', 'RAW-LNG-32', 'YRN-C30', 'YRN-K40', 'YRN-OE12', 'FAB-W120', 'FAB-J180']);

const COOKBOOK = [
  {
    title: 'How to read a cotton fibre test report',
    category: 'Grading guide',
    visibility: 'public',
    tags: 'testing,quality,lint',
    summary: 'What staple length, micronaire, strength, uniformity and leaf grade mean, and how they affect the yarn you can spin.',
    body: `A fibre test report lists measured properties for a lot of bales. Compare it with your own lab results before you accept a lot.

## The main values
- Staple length (mm): the average length of the longer fibres. Longer cotton spins finer, stronger yarn.
- Micronaire: a combined measure of fibre fineness and maturity. Very low values point to immature fibre that can dye unevenly. Very high values point to coarse fibre.
- Strength (g/tex): the force needed to break a bundle of fibres. Higher strength means fewer breaks in spinning and stronger yarn.
- Uniformity index (%): how even the fibre lengths are. A low value means more short fibre, more waste and weaker yarn.
- Colour and leaf grade: whiteness and the amount of leaf and dirt left after ginning.
- Moisture (%): bales that are too wet can mould or lose weight in transit.

## How to use the report
1. Check the staple length against the finest yarn count you plan to spin.
2. Check micronaire and strength together. Both affect yarn strength and dye uptake.
3. Look at uniformity. A lot with a good average length but low uniformity can still spin poorly.
4. Ask for a sample from the same lot so you can confirm the results in your own lab.`,
    internal_notes: 'Sample entry. Internal note: rejection thresholds we use with customers are in the private QC sheet.',
  },
  {
    title: 'Storing cotton bales safely',
    category: 'Storage & handling',
    visibility: 'public',
    tags: 'storage,safety,bales',
    summary: 'Keep bales dry, off the floor and away from ignition sources, and rotate stock so older lots go first.',
    body: `Cotton keeps well when it stays dry and clear of ignition sources.

## Storage rules
- Keep bales off the floor on pallets or dunnage so moisture cannot wick up.
- Store under a roof, away from open doors, leaks and condensation.
- Keep ventilation open so air can move between stacks.
- Use first in, first out so older lots are used first.
- Keep ignition sources away. Cotton burns easily, and smouldering inside a bale can be hard to see.

## Regular checks
1. Inspect the top and sides of stacks for damp patches or mould.
2. Check that bale covers and straps are intact.
3. Keep aisles clear for firefighting access, and follow your local fire regulations for stack height and spacing.`,
    internal_notes: '',
  },
  {
    title: 'Choosing a yarn count by end use',
    category: 'Spinning & yarn',
    visibility: 'public',
    tags: 'yarn,counts',
    summary: 'A short guide to matching yarn count (Ne) to denim, T-shirts and shirting.',
    body: `Yarn count (Ne) tells you how fine a yarn is. A higher Ne number means a finer yarn.

## Typical uses
- Ne 6 to 20: coarse yarn for denim, towels, canvas and workwear.
- Ne 20 to 40: general knitwear, T-shirts and everyday fabric.
- Ne 40 to 80: fine yarn for shirting and premium knit fabric, usually combed.

## Tips
- Finer counts need longer, stronger, more uniform cotton.
- Combing removes short fibres and gives a smoother, stronger yarn, at a higher cost.
- Tell us the fabric weight and end use, and we will suggest a count.`,
    internal_notes: '',
  },
  {
    title: 'Blend recipe: polyester-cotton shirting yarn',
    category: 'Blend recipe',
    visibility: 'private',
    tags: 'blend,polyester,shirting',
    summary: 'Internal 65/35 polyester-cotton recipe for shirting yarn.',
    body: `Sample entry. Replace with your own recipe.

## Blend
- Polyester staple fibre, 1.2 denier: 65%
- Combed cotton, medium-long staple: 35%

## Process notes
1. Card and comb the cotton. Card the polyester.
2. Blend the two slivers at the first drawing passage.
3. Confirm the blend ratio with a lab test on the first lot.`,
    internal_notes: 'Sample entry. Keep supplier names and target cost per kg here. This field never appears on the public website.',
  },
  {
    title: 'Weekly stock count procedure',
    category: 'Storage & handling',
    visibility: 'private',
    tags: 'inventory,procedure',
    summary: 'How the warehouse counts stock and records differences in the inventory system.',
    body: `Sample entry. Replace with your own procedure.

1. Count bales per lot on the first working day of each week.
2. Compare the count with the quantity in the inventory system.
3. If they differ, recount before adjusting.
4. Record the difference as an Adjustment with a note that explains the reason.
5. Report any large adjustment to the warehouse manager.`,
    internal_notes: '',
  },
  {
    title: 'Spinning floor safety checklist',
    category: 'Safety procedure',
    visibility: 'private',
    tags: 'safety,spinning',
    summary: 'Daily checks for lint build-up, machine guards and fire equipment.',
    body: `Sample entry. Replace with your own checklist and local regulations.

## Start of shift
- Clear lint build-up from machines, floors and ledges.
- Confirm machine guards are fitted.
- Check that extinguishers are in place and accessible.

## Before maintenance
1. Stop the machine and isolate its power.
2. Lock and tag the isolator.
3. Test that the machine will not start before working on it.`,
    internal_notes: '',
  },
];

/** Returns { items, cookbook } counts, or null when the database already has data. */
export function seedDemo(db) {
  const existing = db.prepare('SELECT (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM cookbook) AS n').get().n;
  if (existing > 0) return null;

  transaction(db, () => {
    const insertItem = db.prepare(
      `INSERT INTO items (sku, name, category, unit, location, reorder_level, unit_cost, notes, public_listing)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Sample item', ?)`,
    );
    const ids = {};
    for (const [sku, name, category, unit, location, reorder, cost, opening] of ITEMS) {
      ids[sku] = Number(insertItem.run(sku, name, category, unit, location, reorder, cost, LISTED.has(sku) ? 1 : 0).lastInsertRowid);
      applyMovement(db, ids[sku], null, { type: 'receipt', quantity: opening, note: 'Opening balance', lot: '' });
    }
    applyMovement(db, ids['FAB-J180'], null, { type: 'issue', quantity: 300, reference: 'SO-1051', note: 'Whole stock shipped' });
    applyMovement(db, ids['RAW-MED-27'], null, { type: 'issue', quantity: 120, reference: 'SO-1042', note: 'Shipment to customer' });
    applyMovement(db, ids['RAW-MED-27'], null, { type: 'receipt', quantity: 80, lot: 'LOT-117', reference: 'PO-2207', note: 'New lot received' });
    applyMovement(db, ids['YRN-K40'], null, { type: 'issue', quantity: 450, reference: 'SO-1047' });

    const insertEntry = db.prepare(
      `INSERT INTO cookbook (title, category, summary, body, tags, internal_notes, visibility)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of COOKBOOK) {
      insertEntry.run(e.title, e.category, e.summary, e.body, e.tags, e.internal_notes, e.visibility);
    }
  });
  return { items: ITEMS.length, cookbook: COOKBOOK.length };
}

# Stock Pulse

A household inventory for Home Assistant, with a shopping list that fills itself and a sleek dashboard card to run it.

- Keep count of what you have at home: quantity and unit (pieces, packs, rolls, bottles, kg…), category, location (pantry, fridge, **freezer**…), best-before date, notes.
- **Opened it?** Things that keep only a few days once open (cold cuts, sauces, milk) can say so: tap **Opened** in the item's sheet, and *Expiring soon* follows the open pack instead of a best-before date months away.
- **Two packs with different dates?** Turn on **Batches** in the options and an item can hold several best-before dates: the oldest is used first, and *Expiring soon* follows it.
- Give an item a **threshold** and it goes on your shopping list by itself when stock drops to it.
- **Tick it off the shopping list** when you buy it and the bought amount is added back to the inventory.
- A card that looks at home next to the built-in cards: search and quick add, filter chips (status, plus categories and/or locations), grouping, +/- steppers, and an edit sheet. English and Greek.
- **Bought it on the way home?** One tap on **Bought** in an item's sheet adds the amount you'd buy (or the amount on its shopping-list entry), clears the old opened and best-before dates, and takes it off the list.
- **Scan a barcode** to put the shopping away: a pack you already have asks only how much you bought and its best-before date, and adds it to what you have (a can of 200 g or 500 g: each barcode can remember its own amount); a new one opens the add sheet with its name filled in from [Open Food Facts](https://world.openfoodfacts.org). The barcode stays with the item, so the next scan needs no internet.

Screenshots are from Home Assistant 2026.2 (sections view, built-in light and dark themes).

![Light](docs/light.png)

![Dark](docs/dark.png)

| Edit sheet, dark | Phone, light | Phone, dark | Greek |
| --- | --- | --- | --- |
| ![Sheet](docs/sheet-dark.png) | ![Phone light](docs/phone-sheet-light.png) | ![Phone dark](docs/phone-sheet-dark.png) | ![Greek](docs/greek.png) |

**Themes:** the card takes every colour from your Home Assistant theme, so it follows light, dark and auto mode and any custom theme without settings. Colour is used only for items that need attention, and only on the item's icon and the words that say why (*Low*, *Expires tomorrow*); everything else stays neutral. When nothing needs attention, the header says *All stocked up*. With the [Pulse theme](https://github.com/zacharatos/pulse-theme), it reads the theme's shared `--pulse-*` tokens and sits with the other Pulse cards as one family.

## Why an integration and not just a card

A card only runs while a dashboard is open. The shopping-list loop has to work when you tick an item off on your phone in the supermarket, from the companion app, a voice assistant or another to-do app. So Stock Pulse is a small integration that stores the inventory and watches the shopping list, and it serves the card itself. One HACS install gives you both; there is no dashboard resource to add.

## Install

1. HACS → ⋮ → **Custom repositories** → add `https://github.com/zacharatos/stock-pulse-integration`, type **Integration**.
2. Install **Stock Pulse** and restart Home Assistant.
3. **Settings → Devices & services → Add integration → Stock Pulse.** Name the inventory and pick a shopping list (any to-do entity; the built-in `todo.shopping_list` is suggested).
4. Add the card: edit a dashboard → **Add card** → **Stock Pulse Card**.

Minimum Home Assistant version: 2025.7.

## The shopping-list loop

```
 quantity drops to the threshold ──▶  "Toilet paper (9 rolls)" is added to the shopping list
                                                 │
                    ticked off in any app ◀──────┘
                                 │
                                 ▼
               +9 rolls added back to the inventory
```

- **Threshold ("Low at")**: an item is low when its quantity is at or below it. Items without a threshold are never added automatically.
- **Buy amount**: how much to buy each time (a 9-pack of toilet paper). Leave it empty and Stock Pulse buys just enough to get back above the threshold. The entry's text follows the stock while it is on the list.
- **You change the amount in the list** (`Milk (4 bottles)`)? That is what gets restocked.
- **You buy it without the list** (you raise the quantity yourself)? The open entry is removed.
- **You delete the entry from the list** without buying? It is not added again until the item has been above its threshold once.
- **Entries typed by hand** (`Milk`, `dish soap (2)`) restock an item with the same name when ticked off. Turn this off in the options if you don't want it.
- **Run out and restock** clears the old best-before date, since that batch is gone.
- Entries that were already ticked off when you set the integration up are treated as history, not purchases.

Every rule can be switched in **Settings → Devices & services → Stock Pulse → Configure**: shopping list, add low items, restock when bought, match hand-typed entries, remove bought entries from the list, how many days count as "expiring soon", and batches.

Works with any to-do integration that supports adding, updating and removing items (Shopping list, Local to-do, and most cloud lists).

## The card

```yaml
type: custom:stock-pulse-card
```

That is a complete config. Everything below is optional and available in the visual editor.

| Option | Default | What it does |
| --- | --- | --- |
| `inventory` | the only one | Config entry id or name of the inventory, when you have more than one. |
| `title` | inventory name | Card title. |
| `icon` | `mdi:package-variant-closed` | Card icon. |
| `group_by` | `category` | `category`, `location` or `none`. |
| `sort` | `name` | `name`, `quantity` (lowest first) or `expiry` (soonest first). |
| `filter_by` | `location` | Which chips follow the status chips: `location`, `category`, `both` (categories, then locations) or `none`. |
| `locations` | all | Only show these locations, e.g. `[freezer]` for a freezer card. New items get that location. |
| `categories` | all | Only show these categories. |
| `show_search` | `true` | The search box, which doubles as quick add: type a name and press Enter. |
| `show_filters` | `true` | Chips for All, Low, Expiring, On list, and the values chosen by `filter_by`. |
| `show_scan` | `true` | The barcode button in the header (shown only where the camera can scan; see below). |
| `hide_out_of_stock` | `false` | Hide items at 0 (the Low chip and search still find them). |
| `compact` | `false` | Shorter rows; only urgent details are shown under a name. |
| `max_height` | none | e.g. `480px`; the list scrolls inside the card. |

A freezer card:

```yaml
type: custom:stock-pulse-card
title: Freezer
icon: mdi:snowflake
locations: [freezer]
group_by: none
sort: expiry
```

Category chips next to the status chips:

```yaml
type: custom:stock-pulse-card
filter_by: category
```

A category or location chip shows once two or more are in use, in the built-in order (your own names after, A to Z). Tap a filter chip again to go back to everything; search narrows within the chip, and with `hide_out_of_stock` the chip hides what ran out, like the plain list. With a category chip selected, a new item starts in that category. In an item's sheet, **Bought** appears when the item is low, out, or on the shopping list: it adds the amount on the list entry (or the buy amount) in one go, and the entry disappears from the list, exactly as if you had ticked it off. The new packs are sealed and carry their own date, so **Bought** also clears the item's *Opened on* and best-before dates (with batches, it adds a row to date instead and the other batches keep theirs).

## Opened packs

Give an item **Keeps after opening (days)**, the line on the label that says "keeps 10 days in the fridge after opening". When you open one, tap **Opened** in its sheet: today becomes its *Opened on* date, and the date that counts is whichever comes first, the best-before or opened + those days. The row then says *Opened · use within 2 days*, and the item shows up under *Expiring* and in the expiring sensors in time.

- Buying more while one is open keeps the open pack's date. Running out and restocking clears it, since the new packs are sealed.
- Using the open one up (− on a counted item, or a whole pack's worth of a weighed item that has a buy amount) clears the date, and **Opened** is offered again for the next pack. Eating part of it (1.5 → 1.4, or 100 g of a 400 g tub) keeps it.
- The *Opened on* date can be corrected in the sheet, and both fields can be set from actions (`opened_on`, `days_after_opening`).

## Frozen food

Home-frozen food has no printed date, so items in the **Freezer** get two more fields in their sheet: **Frozen on** (today when you add something to the freezer) and **Keeps frozen (months)**. The row says how long it has been in, *Frozen 3 months ago*, in calm text. With a number of months, frozen on + those months becomes the date that counts, like a best-before: the row says *Use within 5 days* as it gets close and *Past its freezer time* in red after, and the item counts in the expiring and expired sensors. Without months it only tells its age.

- It is one date per item, the oldest bag's. Topping up keeps it; running out and buying again clears it, and scanning the new pack in sets it to today.
- Both fields can be set from actions (`frozen_on`, `freezer_months`), on any item.

## Throwing away

In the sheet of an expired or expiring item, **Threw it away** clears it out in one tap: a plain item goes to 0 and loses its dates. With batches, only the batches that are expired or expiring go, and the rest keep their dates. The shopping list follows its usual rules.

## Batches

Two packs of mince frozen on different days, or yoghurts from two shops: one date per item hides the older one. Turn on **Batches** (**Settings → Devices & services → Stock Pulse → Configure**; it is off by default) and an item's sheet gets **Add a batch**. The item then lists its batches, each with a quantity and a best-before date, and the rest works as before:

- The item's **quantity is the total** and its **best-before the earliest date**, so low stock, the shopping list, the sensors, sorting and the *Expiring* chip need nothing new. The row shows just those two.
- **− takes from the first-expiring batch**, then the next. **+** on the row and an entry ticked off the shopping list join the **latest** batch without asking for a date (new stock rarely expires sooner); in the sheet, **Bought** adds a row for you to date, and **Save** keeps it.
- Take the last pack of a batch and it is gone; with one batch left the item is a plain item again. Two packs with the same date are one batch, and an item holds at most 10.
- **Opened** stays one date per item and means the pack in use, which is in the first-expiring batch: using that pack up clears it, as above. If you add a batch that expires *earlier* than the open one, the open pack is still assumed to be in the earliest batch.
- With the option on, `add_item` with a date for an item you already have starts a batch for it; with it off the date replaces the old one, as it always did. `adjust_quantity` takes an `expiry` for the same reason: `amount: 6` with `expiry: 2026-12-01` adds a batch. Both work whatever the option says for items that already hold batches, which always show them.
- Actions can set the whole list: `batches: [{quantity: 1, expiry: "2026-10-25"}, {quantity: 2, expiry: "2026-11-30"}]` (quantity and expiry are then derived, whatever they say).
- Rolling back to an older release is safe: it still reads the correct quantity and date, and when 1.5 loads again it brings the batches back in step with whatever you changed in between.

## Scanning barcodes

The **barcode button** in the card's header opens a barcode scanner. Point the phone at the barcode on a pack:

- **A pack you already have** (its barcode is on an item): scanning it means you bought it. A short sheet asks only two things: **Bought**, starting at one pack (the barcode's own amount if it has one, else the item's *Buy amount*, a 9-pack of rolls or a 400 g block, else one step), and its **Best before** date. Change the amount to what you bought (one pack of bake rolls in the cupboard, two more bought: scan, type 2, **Add**, and you have 3). **Add** puts them in with their date as a batch of their own, so the packs you already had keep theirs; without a date they simply top up what you have (and if you had run out, the old date goes with the old packs). **Edit item** opens the full sheet instead.
- **Packs of different sizes** (a 200 g and a 500 g can of the same beans): tick **Remember … for this barcode** when you add, and that barcode starts at its own amount next time. In the full sheet the barcodes field shows them as `3256222113555 = 200, 3564700005200 = 500`, and you can type them that way too.
- **A new pack:** the add sheet opens with the name, a category and the brand and pack size (in *Notes*) from [Open Food Facts](https://world.openfoodfacts.org), or from Open Beauty Facts and Open Products Facts for toiletries and household things. Check it, add a date or a threshold, and save.
- **Not in any database** (many local and own-brand products aren't): the add sheet opens empty. Give it a name and save. The barcode is kept either way, so the next scan of that pack is recognised straight away.

Only the barcode digits are sent, to Open Food Facts and its sister databases, and only for barcodes that aren't on an item yet. Answers are kept in memory for a while. No account or key is needed. The product data is © Open Food Facts contributors, [ODbL](https://opendatacommons.org/licenses/odbl/1-0/).

Where it works:

- **In the companion app** the card uses the app's own scanner, so it works however you reach Home Assistant, **local IP and plain `http://` included**, with no certificate or domain.
- **In a browser** the card uses the browser's camera, which browsers only allow on **HTTPS** (Home Assistant Cloud, or your own certificate), in Chrome or Edge (Android, or a laptop with a camera). On plain `http://`, Safari or Firefox the button doesn't show in the browser.
- **A handheld USB or Bluetooth barcode scanner works everywhere:** click the search box and scan. The card treats the digits the same way.
- The scanner also has a field to **type the numbers**, for a barcode the camera can't read.
- Barcodes appear in an item's sheet once it has one, and you can edit them there (several, separated by commas). Searching for the digits finds the item.

Built-in units, categories and locations are translated; you can also type your own (a "Garage" location, a "Ferments" category, a "carton" unit).

## Sensors

Each inventory gets four sensors, each with an `items` attribute listing the matching items (with `expiry`, the best-before date, and `use_by`, the date that counts once a pack is open; items that hold several dates also list their `batches`, and `expiry` is the earliest):

| Sensor | Counts |
| --- | --- |
| `sensor.<name>_in_stock` | items with quantity above 0 |
| `sensor.<name>_low_stock` | items at or below their threshold, or at 0 |
| `sensor.<name>_expiring_soon` | items whose date is within the "expiring soon" days |
| `sensor.<name>_expired` | items past their date |

## Actions

All take an optional `inventory` (needed only if you have several). `item` is a name (case-insensitive), an id, or one of the item's barcodes.

| Action | Use |
| --- | --- |
| `stock_pulse.add_item` | Add an item; if one with that name (or that `barcode`) exists, its quantity is increased (by `quantity`, else by the barcode's own amount from `barcode_amounts`, else by 1). `batches` sets several quantity and best-before pairs at once. |
| `stock_pulse.update_item` | Change any field. `barcode` adds one barcode to the item; `barcodes` replaces the list; `barcode_amounts` (`{"3256222113555": 200}`) sets what one pack with each barcode adds, and a barcode given there joins the list; `batches` replaces its batches. |
| `stock_pulse.adjust_quantity` | `amount: -1` when you finish one, `+6` when you unpack. Great on an NFC tag. A positive amount can carry the `expiry` of what you add (its own batch when the date is new). |
| `stock_pulse.remove_item` | Delete an item. |
| `stock_pulse.add_to_shopping_list` | Put an item on the list now. |
| `stock_pulse.sync_shopping_list` | Read the list now (it is also read on every change and every 10 minutes). |
| `stock_pulse.get_items` | Returns items (`only: low / out / on_shopping_list`, `location`, `category`) for scripts and voice assistants. |

## Events

`stock_pulse_low_stock`, `stock_pulse_added_to_shopping_list` and `stock_pulse_restocked`, with the item's name, quantity, unit, location and category.

### Example: a morning heads-up about expiring food

```yaml
triggers:
  - trigger: time
    at: "08:00:00"
conditions:
  - condition: numeric_state
    entity_id: sensor.home_expiring_soon
    above: 0
actions:
  - action: notify.mobile_app_phone
    data:
      title: Use these soon
      message: >
        {{ state_attr('sensor.home_expiring_soon', 'items') | map(attribute='name') | join(', ') }}
```

### Example: an NFC tag on the coffee cupboard

```yaml
triggers:
  - trigger: tag
    tag_id: coffee
actions:
  - action: stock_pulse.adjust_quantity
    data:
      item: Coffee
      amount: -1
```

## Development

```bash
npm install
npm run typecheck && npm test && npm run build   # card → custom_components/stock_pulse/frontend/
bash scripts/install-test-deps.sh && pytest     # integration
python3 -m http.server 8765                      # then open /test/harness.html (?dark=1, ?lang=el, ?missing=1, ?batches=1)
pwsh scripts/deploy-dev.ps1                      # maintainer: try a build in your own HA before tagging (Samba share)
```

The built card is committed on purpose: HACS installs `custom_components/stock_pulse` straight from the tag. See [AGENTS.md](AGENTS.md) for the project's working rules.

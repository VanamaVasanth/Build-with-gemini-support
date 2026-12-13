"""The 17 products shown on the website, so inventory and catalogue use the same names."""
from app.enums import Unit

CATEGORY_FIBRES = "Cotton, wool and jute"
CATEGORY_RICE = "Rice"
CATEGORY_GRAINS = "Grains"
CATEGORY_PULSES = "Pulses and oilseeds"

# (sku, name, category, unit)
PRODUCTS = [
    ("CTN-MED", "Cotton lint, medium staple", CATEGORY_FIBRES, Unit.bales),
    ("CTN-LNG", "Cotton lint, long staple", CATEGORY_FIBRES, Unit.bales),
    ("WOL-MER", "Merino wool, scoured", CATEGORY_FIBRES, Unit.bales),
    ("WOL-XBR", "Crossbred wool, greasy", CATEGORY_FIBRES, Unit.bales),
    ("JUT-RAW", "Raw jute fibre", CATEGORY_FIBRES, Unit.bales),
    ("RIC-BAS", "Basmati rice", CATEGORY_RICE, Unit.metric_tons),
    ("RIC-WHT", "Long-grain white rice", CATEGORY_RICE, Unit.metric_tons),
    ("RIC-PBL", "Parboiled rice", CATEGORY_RICE, Unit.metric_tons),
    ("RIC-BRK", "Broken rice", CATEGORY_RICE, Unit.metric_tons),
    ("GRN-WHT", "Milling wheat", CATEGORY_GRAINS, Unit.metric_tons),
    ("GRN-MZE", "Maize (corn)", CATEGORY_GRAINS, Unit.metric_tons),
    ("GRN-BAR", "Barley", CATEGORY_GRAINS, Unit.metric_tons),
    ("GRN-SOR", "Sorghum", CATEGORY_GRAINS, Unit.metric_tons),
    ("PUL-CHK", "Chickpeas", CATEGORY_PULSES, Unit.metric_tons),
    ("PUL-LEN", "Red lentils", CATEGORY_PULSES, Unit.metric_tons),
    ("OIL-SOY", "Soybeans", CATEGORY_PULSES, Unit.metric_tons),
    ("OIL-SES", "Sesame seed", CATEGORY_PULSES, Unit.metric_tons),
]

import enum


class Role(enum.StrEnum):
    admin = "admin"      # everything, including user management
    manager = "manager"  # catalogue, warehouses, adjustments, cookbook writing
    staff = "staff"      # day-to-day stock movements, read access to internal data


ROLE_RANK = {Role.staff: 1, Role.manager: 2, Role.admin: 3}


class Visibility(enum.StrEnum):
    public = "public"    # readable by anyone, no login
    private = "private"  # internal, login required


class Unit(enum.StrEnum):
    metric_tons = "metric_tons"
    kg = "kg"
    bales = "bales"


class MovementType(enum.StrEnum):
    receipt = "receipt"
    issue = "issue"
    transfer_out = "transfer_out"
    transfer_in = "transfer_in"
    adjustment = "adjustment"

class CertificateType(enum.StrEnum):
    quality_management = "quality_management"  # for example ISO 9001
    food_safety = "food_safety"                # for example ISO 22000, HACCP
    organic = "organic"
    halal = "halal"
    kosher = "kosher"
    origin = "origin"                          # certificate of origin
    phytosanitary = "phytosanitary"
    fumigation = "fumigation"
    inspection = "inspection"                  # independent quality or quantity inspection
    license = "license"                        # export, import or trading licence, registration
    other = "other"

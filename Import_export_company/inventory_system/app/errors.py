"""Domain errors. A single handler in main.py turns them into JSON responses."""


class InventoryError(Exception):
    status_code = 400

    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


class NotFound(InventoryError):
    status_code = 404


class Conflict(InventoryError):
    status_code = 409


class InsufficientStock(Conflict):
    pass


class Invalid(InventoryError):
    status_code = 422

class TooLarge(InventoryError):
    status_code = 413


class UnsupportedFile(InventoryError):
    status_code = 415

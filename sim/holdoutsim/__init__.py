"""holdout integration-strategy simulator (discrete-event)."""
from .params import Params, preset, SOURCES
from .metrics import simulate

__all__ = ["Params", "preset", "SOURCES", "simulate"]

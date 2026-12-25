from datetime import datetime, timedelta, timezone

from pe_core.costbook import CostBook, _write_json
from pe_core.parsing import Window

T = datetime(2026, 12, 25, 8, 0, tzinfo=timezone.utc)


def test_a_session_learned_late_marks_the_half_hours_already_recorded(tmp_path):
    book = CostBook(str(tmp_path), timezone.utc)
    rows = [{"start": (T + timedelta(minutes=30 * i)).isoformat(), "free": False} for i in range(-1, 3)]
    _write_json(book._day_path(T.date()), rows)
    window = [Window(T, T + timedelta(hours=1))]
    assert book.mark_free(window) == 2
    assert [r["free"] for r in book.day_records(T.date())] == [False, True, True, False]
    assert book.mark_free(window) == 0

from money import vat


def test_round_down():
    assert vat(1005) == 100
    assert vat(1099) == 109


def test_exact():
    assert vat(1000) == 100

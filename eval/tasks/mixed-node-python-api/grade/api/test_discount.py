from discount import apply_discount


def test_ten_percent():
    assert apply_discount(10000, 0.1) == 9000


def test_no_discount():
    assert apply_discount(5000, 0) == 5000


def test_round_down():
    assert apply_discount(999, 0.15) == 849

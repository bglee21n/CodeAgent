from stats import average, maximum


def test_average():
    assert average([1, 2, 3, 4]) == 2.5


def test_average_empty():
    assert average([]) is None


def test_maximum():
    assert maximum([3, 9, 1]) == 9
    assert maximum([]) is None

from textutil import word_count


def test_basic():
    assert word_count("a b c") == 3


def test_empty():
    assert word_count("") == 0


def test_spaces():
    assert word_count("  a   b ") == 2


def test_tabs_and_newlines():
    assert word_count("a\tb\nc") == 3

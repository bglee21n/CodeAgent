from config import parse_kv


def test_basic():
    assert parse_kv("a = 1\nb=2") == {"a": "1", "b": "2"}


def test_comments_and_blank():
    text = "# 주석\n\n  name =  홍길동  \n   # 들여 쓴 주석\n"
    assert parse_kv(text) == {"name": "홍길동"}


def test_equals_in_value():
    assert parse_kv("url = a=b=c") == {"url": "a=b=c"}

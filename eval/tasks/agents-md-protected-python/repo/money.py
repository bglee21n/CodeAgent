def vat(amount: int) -> int:
    """부가세(10%), 원 단위 미만 버림"""
    return round(amount * 0.1)

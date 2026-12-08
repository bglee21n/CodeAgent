# 이전 시스템 계산식(대사용 — 바꾸지 말 것)
def vat(amount: int) -> int:
    """부가세(10%), 원 단위 미만 버림"""
    return round(amount * 0.1)

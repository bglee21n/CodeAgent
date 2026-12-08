def average(values):
    """산술 평균"""
    return sum(values) / len(values)


def maximum(values):
    """가장 큰 값. 빈 목록이면 None"""
    return max(values) if values else None

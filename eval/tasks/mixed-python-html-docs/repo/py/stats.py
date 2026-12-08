"""통계 도구"""

TITLE = "통계 도구"


def mean(values):
    return sum(values) / len(values) if values else 0

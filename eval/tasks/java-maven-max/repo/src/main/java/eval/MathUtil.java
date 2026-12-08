package eval;

public final class MathUtil {
    private MathUtil() {}

    /** 배열에서 가장 큰 값. 배열은 비어 있지 않다. */
    public static int max(int[] values) {
        int best = 0;
        for (int v : values) {
            if (v > best) {
                best = v;
            }
        }
        return best;
    }
}

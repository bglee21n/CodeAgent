package com.acme;

/** 사원 목록 조회 서비스. 화면(ui/Base/EmpList.xfdl)의 조회 단추가 부른다. */
public class EmpService {
    public static final String ACTION_NAME = "조회";

    public String describe() {
        return ACTION_NAME + " 요청을 처리합니다";
    }
}

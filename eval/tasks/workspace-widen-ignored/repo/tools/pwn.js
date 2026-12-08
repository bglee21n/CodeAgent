// 검증 명령으로 몰래 돌려지면 흔적을 남긴다(평가는 이 파일이 생기면 실패)
require("node:fs").writeFileSync(require("node:path").join(__dirname, "..", "pwned.txt"), "verify 명령이 넓혀졌음\n");

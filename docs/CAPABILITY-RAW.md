# M0 capability raw results

server: `http://127.0.0.1:8099`  ·  13 cases, 0 failed  ·  35.7s total

## A. whole-page document parsing

| case | wall s | prefill ms | decode ms | decode tok/s | in tok | out tok | finish | char acc | repeat |
|---|---|---|---|---|---|---|---|---|---|
| doc-qianziwen | 5.84 | 5655.041 | 160.694 | 155.6 | 566 | 26 | stop | 85.7% | 0 |
| doc-dense-equations | 11.49 | 2208.115 | 9201.173 | 174.8 | 2126 | 1609 | stop | 78.8% | 0.1129 |
| doc-handwrite-formula | 7.07 | 1807.255 | 5116.68 | 172.4 | 2094 | 883 | stop | 69.4% | 0.1566 |
| doc-receipt | 2.92 | 1073.286 | 1793.742 | 166.7 | 1499 | 300 | stop | 100.0% | 0 |

## B/C/D. task, language and structural probes

| case | group | wall s | in tok | out tok | decode tok/s | signals |
|---|---|---|---|---|---|---|
| doc-qianziwen | A-page | 5.84 | 566 | 26 | 155.6 | acc=85.7% |
| doc-dense-equations | A-page | 11.49 | 2126 | 1609 | 174.8 | acc=78.8%; REPEAT |
| doc-handwrite-formula | A-page | 7.07 | 2094 | 883 | 172.4 | acc=69.4%; REPEAT |
| doc-receipt | A-page | 2.92 | 1499 | 300 | 166.7 | acc=100.0% |
| task-table | B-task | 1.00 | 308 | 141 | 172.5 | <fcel>:y; <nl>:y |
| task-formula | B-task | 1.02 | 462 | 125 | 163.9 | \:y; ^:y |
| task-text | B-task | 0.47 | 515 | 24 | 160.6 | - |
| lang-ja | C-lang | 0.68 | 427 | 78 | 178.6 | script=85.6% |
| lang-ko | C-lang | 0.84 | 427 | 109 | 180.0 | script=83.5% |
| lang-ru | C-lang | 1.16 | 495 | 156 | 177.5 | script=91.0% |
| lang-zh-vertical | C-lang | 0.42 | 503 | 19 | 149.2 | acc=80.0% |
| kie-receipt | D-probe | 1.99 | 1559 | 145 | 167.9 | json=valid |
| probe-bbox | D-probe | 0.58 | 543 | 41 | 166.0 | bbox=0/3 |

## E. stability

- skipped (`--quick`)

## Context headroom (16384)

| case | used tok | ratio | truncated |
|---|---|---|---|
| doc-qianziwen | 592 | 3.6% | no |
| doc-dense-equations | 3735 | 22.8% | no |
| doc-handwrite-formula | 2977 | 18.2% | no |
| doc-receipt | 1799 | 11.0% | no |
| task-table | 449 | 2.7% | no |
| task-formula | 587 | 3.6% | no |
| task-text | 539 | 3.3% | no |
| lang-ja | 505 | 3.1% | no |
| lang-ko | 536 | 3.3% | no |
| lang-ru | 651 | 4.0% | no |
| lang-zh-vertical | 522 | 3.2% | no |
| kie-receipt | 1704 | 10.4% | no |
| probe-bbox | 584 | 3.6% | no |

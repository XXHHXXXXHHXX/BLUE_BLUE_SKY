    #!/bin/bash

# 使用命令替换将 grep 的结果作为数组元素

l3s=($(ls /sys/devices | grep _l3 | sort))
l3_all=($(ls /sys/devices | grep _l3 | wc -l))
mode=$1
perf_cmd=$2
taskset_range=$3
tracetag_opt=$4
l3_pmu_generate() {
    rm -rf tmp_all
    # 每批的大小
    batch_size=7
    # 总共处理 0 到 255 共 256 个数字
    total_numbers=256
    SECONDS=0

    # 使用 for 循环，分批处理
    for ((i=0; i<total_numbers; i+=batch_size)); do
        # 计算当前批次的结束数字
        end=$((i + batch_size - 1))
        if [ $end -ge $total_numbers ]; then
            end=$((total_numbers - 1))
        fi

        # # # 计算已完成的比例
        percent=$((i * 100 / total_numbers))
        
        # 打印进度条
        num_hashes=$((i * 40 / total_numbers))  # 每个进度条长度为40字符
        bar=$(printf "%-${num_hashes}s" "#" | tr ' ' '#')  # 填充#
        spaces=$(printf "%-$((40 - num_hashes))s" " ")  # 填充空格
        tput cup 21 0
        printf "\rL3: [%s%s] %02d%%    " "$bar" "$spaces" "$percent"

        perf_events=''
        # 处理当前批次的数字
        for ((event_num=i; event_num<=end; event_num++)); do
            event_num_hex=`printf '%X\n' ${event_num}`
            for l3 in "${l3s[@]}"; do
                perf_events="${perf_events},${l3}/event=0x${event_num_hex}/"
            done
        done
        perf_events=`echo ${perf_events} | cut -d',' -f2-`

        taskset $taskset_range perf stat -x ',' $perf_cmd -e $perf_events --timeout=1000 >> tmp_all 2>&1
    done
    tput cup 21 0
    echo -e "L3 USED：$SECONDS Seconds                                                    "
}

l3_csv_generate() {

    declare -A dict

    # 处理 CSV 文件
    while IFS=',' read -r key desc; do
        dict[$key]="$desc"
    done < data.csv
    rm -rf result*
    

    #将统计event_id和中文描述进行匹配并且输出
    while IFS=',' read -r count NONE module_name_name_and_event_num end; do
        read module_name event_num_hex <<< $(echo $module_name_name_and_event_num | awk -F'[/=]' '{print $1, $3}')
        event_num_hex=`printf '0x%02X\n' ${event_num_hex}`
        if [ "${count}" -eq "${count}" ] 2>/dev/null; then
            echo "${event_num_hex},${dict[$event_num_hex]},${count}" >> result_$module_name.csv
        else
            echo "${event_num_hex},${dict[$event_num_hex]},0" >> result_$module_name.csv
        fi 

    done < tmp_all

    for l3 in "${l3s[@]}"; do
        sed -i 's/\r//g' result_${l3}.csv
        sed -i 's/[\";；，]//g' result_${l3}.csv
    done 
}
# for key in "${!dict[@]}"; do
#     echo "$key: ${dict[$key]}"
# done
# 输出数组内容
# for l3 in "${l3s[@]}"; do
#     #统计0x0 ~ 0x255的事件
#     echo "$l3"
#     if [ "$mode" == "data" ]; then
#         l3_pmu_generate $l3 &
#     fi
#     if [ "$mode" == "csv" ]; then
#         l3_csv_generate $l3 &
#     fi
#     pids[$i]=$!
# done
# for pid in ${pids[@]}; do
#   wait $pid
# done
if [ "$mode" == "data" ]; then
    l3_pmu_generate
fi

if [ "$mode" == "csv" ]; then
    l3_csv_generate
fi
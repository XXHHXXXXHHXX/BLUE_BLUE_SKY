#基本请求数量
L3T_0=("0x00" "0x01" "0x02" "0x03" "0x08" "0x09" "0x0A" "0x10" "0x11" "0x12" "0x13" "0x14" "0x15" "0x19" "0x1A" "0x1B" "0x1F" "0x20" "0x21" "0x22" "0x23" "0x28" "0x29" "0x2A" "0x2B" "0x2C" "0x2D" "0x2E" "0x34" "0x35" "0x36" "0x37" "0x38" "0x39" "0x3A" "0x3B" "0x3C" "0x3D" "0x3E" "0x3F" "0x42" "0x68" "0x69" "0x6A" "0x6B" "0x6C" "0x6D" "0x6E" "0x6F" "0x7A" "0x7B" "0x7C" "0x7D" "0x7E" "0x7F" "0x96" "0x97" "0xD0" "0xD4" "0xD5" "0xD6" "0xD7" "0xD8" "0xD9" "0xDA" "0xDB" "0xDC" "0xDD" "0xDE" "0xE0" "0xE1" "0xE2" "0xE3" "0xEA" "0xEB" "0xEC" "0xED" "0xEE" "0xEF" "0xF0" "0xF1" "0xF2" "0xF3" "0xF4" "0xF5" "0xF6" "0xF7" "0xF8" "0xF9" "0xFA" "0xFB" "0xFC" "0xFD" "0xFE" "0xFF")
#延迟
L3T_1=("0x80" "0x81" "0x82" "0x83" "0x84" "0x85" "0x86" "0x87" "0x88" "0x89" "0x8A" "0x8B" "0x8E" "0xC0" "0xC1" "0xC2" "0xC3" "0xC4" "0xC5" "0xC6" "0xC7" "0xC8" "0xC9" "0xCA" "0xCB" "0xCE")
#并发（平均OST，每周期平均多少请求并行执行）
L3T_2=("0x7F" "0x80" "0x81" "0x82" "0x83" "0x84" "0x85" "0x86" "0x87" "0x88" "0x89" "0x8A" "0x8E")
#请求带宽（请求数量/cycle）
L3T_3=("0x7F" "0xC0" "0xC1" "0xC2" "0xC3" "0xC4" "0xC5" "0xC6" "0xC7" "0xC8" "0xC9" "0xCA" "0xCE")
#数据带宽(GB/s,3G频率)
L3T_4=("0x7F" "0xB8" "0xBA" "0xBB" "0xBC")
#命中率
L3T_5=("0x00" "0x02" "0x20" "0x22" "0x48" "0xB8")
#L3T Top-Down
L3T_6=("0x7F" "0x90" "0x98" "0x99" "0x9A" "0xB0" "0xB1" "0xB2" "0xB3")
#L3T SPIPE Top-Down
L3T_7=("0x7F" "0x9B" "0x9C" "0x9D" "0x9E" "0x9F" "0xA0" "0xA1" "0xA2" "0xA3" "0xA4")
#L3T CPIPE Top-Down
L3T_8=("0x7F" "0xA5" "0xA6" "0xA7" "0xA8" "0xA9" "0xAA" "0xAB" "0xAC" "0xAD" "0xAE")

#基本请求数量
MATA_0=("")
#延迟
MATA_1=("0xC0" "0xC1" "0xC2" "0xC3" "0xC4" "0xC5" "0xC6" "0xC8" "0xC9" "0xCA" "0xCB" "0xCC" "0xCD" "0xCE")
#并发（平均OST，每周期平均多少请求并行执行）
MATA_2=("0x55" "0xC0" "0xC1" "0xC2" "0xC3" "0xC4" "0xC5" "0xC6")
#请求带宽（请求数量/cycle）
MATA_3=("0x55" "0xC8" "0xC9" "0xCA" "0xCB" "0xCC" "0xCD" "0xCE")
#数据带宽(GB/s,3G频率)
MATA_4=("0x55" "0x5C")
#命中率
MATA_5=("0x40" "0x41" "0x42" "0x43")
#MATA Top-Down
MATA_6=("0x00" "0x55" "0x58" "0x59" "0x5A" "0x5B" "0x74" "0x75" "0x76" "0x77" "0x78" "0x79" "0x7A" "0xC2" "0xCA")

#基本请求数量
DDR_0=("0x00" "0x01" "0x02" "0x03" "0x04" "0x06" "0x07" "0x08" "0x09" "0x0B" "0x0F" "0x30" "0x31" "0x32" "0x40" "0x41" "0x44" "0x47" "0x48" "0x49")
#延迟
DDR_1=("0x41" "0x44" "0x80" "0x81")
#请求带宽（请求数量/cycle）
DDR_2=("0x00" "0x83" "0x84")
#GBUF
ddr_3=("0x42" "0x43" "0x45" "0x46")

now_dir=`pwd`
ddrc_dir=$now_dir/ddrc
l3_dir=$now_dir/l3
pa_dir=$now_dir/pa
mata_dir=$now_dir/mata


sccl_ids=("1" "3" "9" "11")          #totem die_id 
tracetag_req=$1
rm -rf tmp.txt
#echo "tracetag_req: $tracetag_req"
l3c_start=0
#920B是10个l3t，920C是8个l3t
l3c_end=9
#l3c_end=0
hha_start=0
hha_end=3
ddrc_start=0
#920B是6通道，920C是4通道
#ddrc_end=5
ddrc_end=3
ddrc_subid_start=0
ddrc_subid_end=1
l3s=($(ls /sys/devices | grep _l3 | sort))
# first_half=()  # 存放 l3c0~l3c4
# second_half=() # 存放 l3c5~l3c9

# # 遍历数组并分类
# for device in "${l3s[@]}"; do
#     if [[ $device =~ l3c[5-9]$ ]]; then
#         second_half+=("$device")
#     else
#         first_half+=("$device")
#     fi
# done

# # 合并数组（l3c0~4 在前，l3c5~9 在后）
# l3s=("${first_half[@]}" "${second_half[@]}")

hhas=($(ls /sys/devices | grep hha | sort))
# first_half=()  # 存放 l3c0~l3c4
# second_half=() # 存放 l3c5~l3c9

# # 遍历数组并分类
# for device in "${hhas[@]}"; do
#     if [[ $device =~ hha[2-3]$ ]]; then
#         second_half+=("$device")
#     else
#         first_half+=("$device")
#     fi
# done

# # 合并数组（l3c0~4 在前，l3c5~9 在后）
# hhas=("${first_half[@]}" "${second_half[@]}")

l3cs=`ls /sys/devices/|grep _l3c|wc -l`
hhacs=`ls /sys/devices/|grep hha|wc -l`

index_add=8
#分4批
l3_batch_size=$(( l3cs / 1 ))  
hha_batch_size=$(( hhacs / 1 ))

#0x00C6_05C3_0000	0x20C6_05C3_0000	0x004605C31B20	0x204605C31B20
#done
# ./devmem 0x00C605C31B20 32 0x1A05
# ./devmem 0x20C605C31B20 32 0x1A05
# ./devmem 0x004605C31B20 32 0x1A05
# ./devmem 0x204605C31B20 32 0x1A05

##延迟##
index=0
L3T_len=${#L3T_1[@]}
MATA_len=${#MATA_1[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_1[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_1[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
        echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done

    # 更新索引
    index=$((index + index_add))

done



##并发##
index=0
L3T_len=${#L3T_2[@]}
MATA_len=${#MATA_2[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_2[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_2[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
        echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done
    # 更新索引
    index=$((index + index_add))

done


##请求带宽##
index=0
L3T_len=${#L3T_3[@]}
MATA_len=${#MATA_3[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_3[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_3[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done
    # 更新索引
    index=$((index + index_add))

done

##数据带宽##
index=0
L3T_len=${#L3T_4[@]}
MATA_len=${#MATA_4[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_4[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_4[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done
    # 更新索引
    index=$((index + index_add))

done

##命中率##
index=0
L3T_len=${#L3T_5[@]}
MATA_len=${#MATA_5[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_5[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_5[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done
    # 更新索引
    index=$((index + index_add))

done


##Top-Down
index=0
L3T_TD=("${L3T_6[@]}" "${L3T_7[@]}" "${L3T_8[@]}")
L3T_len=${#L3T_TD[@]}
MATA_len=${#MATA_6[@]}
while [ $index -lt $L3T_len ] || [ $index -lt $MATA_len ]; do
    # 从 L3T_1 数组中取 4 个元素
    if [ $index -lt $L3T_len ]; then
        L3T_slice=("${L3T_TD[@]:$index:$index_add}")
    else
        L3T_slice=()  # 如果 L3T_1 已经取完，设置为空数组
    fi

    # 从 MATA_1 数组中取 4 个元素
    if [ $index -lt $MATA_len ]; then
        MATA_slice=("${MATA_6[@]:$index:$index_add}")
    else
        MATA_slice=()  # 如果 MATA_1 已经取完，设置为空数组
    fi

    l3_start=0
    hha_start=0
    while true ; do
        end_l3=$((l3_start + l3_batch_size))
        end_hha=$((hha_start + hha_batch_size))
        # 确保不超出数组范围
        if [ $end_l3 -gt $l3cs ]; then
            break
        fi
        
        # 提取当前批次的元素
        temp_l3s=("${l3s[@]:$l3_start:$l3_batch_size}")
        temp_hhas=("${hhas[@]:$hha_start:$hha_batch_size}")
        
        # 在这里添加你对这批元素的具体处理代码
        for event_num in "${L3T_slice[@]}"
            do
                event_num_hex=`printf '%X\n' ${event_num}`
                module="l3c"
                for l3 in ${temp_l3s[@]}
                do
                    perf_events="${perf_events},${l3}/event=0x${event_num_hex},tt_req=0x4/"
                done
            done

        for event_num in "${MATA_slice[@]}"
        do
            event_num_hex=`printf '%X\n' ${event_num}`
            module="hha"
            for hha in ${temp_hhas[@]}
            do
                perf_events="${perf_events},${hha}/event=0x${event_num_hex},tracetag_en=1/"
            done
        done

        perf_events=$(echo $perf_events | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')

        result_file=$(date +%d%H%M%S)
echo $perf_events
        perf stat -x ',' -e $perf_events -I 1000 sleep 2 > tmp_all 2>&1
        total_lines=$(wc -l < tmp_all)

        # 计算保留的后半部分行数
        half_lines=$((total_lines / 2))
        tail -n "$half_lines" "tmp_all" | sed 's/^[^,]*,//' > "$result_file"
        start_1=$(($l3_batch_size*${#L3T_slice[@]}))
        start_2=$(($start_1+1))
        sed -n "1,$start_1 p" "$result_file" >> $l3_dir/tmp_all
        sed -n "$start_2,\$p" "$result_file" >> $mata_dir/tmp_all

        rm -rf $result_file
        rm -rf tmp_all
        perf_events=""
        
        # 更新起始索引
        l3_start=$end_l3

        hha_start=$end_hha
    done
    # 更新索引
    index=$((index + index_add))

done

# ./devmem 0x00C605C31B20 32 0x1800
# ./devmem 0x20C605C31B20 32 0x1800
# ./devmem 0x004605C31B20 32 0x1800
# ./devmem 0x204605C31B20 32 0x1800
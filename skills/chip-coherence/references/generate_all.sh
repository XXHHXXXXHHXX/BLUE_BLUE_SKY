# 定义处理 Ctrl+C (SIGINT) 信号的函数
handle_sigint() {
    
    pkill -f gen
    pkill -f perf
    # 在这里执行你希望在收到 Ctrl+C 时执行的操作
    clear
    echo "Stop Now!!!"
    exit 1  # 退出脚本或执行其他操作
}

# 使用 trap 命令捕获 SIGINT 信号
trap handle_sigint SIGINT
set -e
pid=-1
tid=-1
start_core=-1
end_core=-1
mode=''
tracetag_en=''
component=''
function Usage () {
	cat <<-END >&2
	Usage: `basename $0` Used to Monitor the CPU Performance
	        
            -s                    # Start_core, default c0.
            -e                    # End_core, default c0.
            -p                    # pid, default 0.
            -t                    # tid, default 0.         
            -h                    # Print help info.
            -c                    # choose which soc component to collect, l3/hha/pa/ddrc, default all
            -m                    # The mode for generating data or top-down
            -r                    # open tracetag L3:0x4 read请求 | 0x5 write请求 | 0x6 atomic store请求 | 0x7 atomic non-store请求 \
                                    HHA:无论指定哪个数，都统计所有请求
        eg,
            第一步，生成抓取数据
            #采集所有的总线模块topdown
            sh generate_all.sh -m data; 
            #采集指定的总线模块topdown
            sh generate_all.sh -m data -c l3;

            第二步，生成csv数据
            #生成所有的总线模块csv
            sh generate_all.sh -m csv; 
            #生成指定的总线模块csv
            sh generate_all.sh -m csv -c l3;

            第三步，生成top-down，结果在1630目录下
            #生成所有的总线模块topdown
            sh generate_all.sh -m tma; 
            #生成指定的的总线模块topdown
            sh generate_all.sh -m tma -c l3;

END
	exit
}

if [ $# == 0 ] ; then
	echo "Please Select Options"
    Usage
	exit
fi


while getopts s:c:e:p:t:m:r:h opt
do

	case $opt in
		s)  start_core=$OPTARG
			 ;;
		e)  end_core=$OPTARG
			 ;;
		p)  pid=$OPTARG
			 ;;  
		t)  tid=$OPTARG
			 ;;               
		m)  mode=$OPTARG
			 ;;
        r)  tracetag_en=$OPTARG
			 ;;
        c)  component=$OPTARG
             ;;
		h|?)  Usage
			 ;;
	esac
done

if [ -z "$mode" ]; then
    echo "Please Select Mode: -m data or -m tma or -m csv"
    Usage
    exit
fi

if [[ -n "$tracetag_en" ]]; then
    if (( $tracetag_en != 0x4 && $tracetag_en != 0x5 && $tracetag_en != 0x6 && $tracetag_en != 0x7 )); then
        echo "tracetag_en is not 0x4 or 0x5 or 0x6 or 0x7"
        Usage
        exit
    fi
fi


now_dir=`pwd`
ddrc_dir=$now_dir/ddrc
l3_dir=$now_dir/l3
pa_dir=$now_dir/pa
mata_dir=$now_dir/mata

cpu_count=$(nproc)  # 获取 CPU 核心数量
cpu_range=$(seq -s ',' 1 $((cpu_count-1)))
if [[ $start_core -ge 0 ]] && [[ $end_core -ge 0 ]]; then
    cmd_core="-C ${start_core}-${end_core}"
    
    exclude_range=$(seq -s ',' $start_core $end_core)
    for exclude in $(echo $exclude_range | tr ',' ' '); do
        cpu_range=$(echo $cpu_range | sed "s/\b$exclude\b//g")
    done

    # 清理多余的逗号（如果有）
    cpu_range=$(echo $cpu_range | sed 's/,,*/,/g' | sed 's/^,//' | sed 's/,$//')
fi

cpu_range="-c ${cpu_range}"

if [[ $pid -ge 0 ]] ; then
    cmd_pid="-p ${pid}"
fi 

if [[ $tid -ge 0 ]]; then
    cmd_tid="-t ${tid}"
fi

perf_cmds="${cmd_core} ${cmd_pid} ${cmd_tid}"
lc_cmds="${lc_core} ${cmd_pid} ${cmd_tid}"
if [ "$mode" == "data" ]; then
    rm -rf result/
    mkdir result
    echo "Start to running CPU top-down"
    if [[ $start_core -ge 0 ]] && [[ $end_core -ge 0 ]]; then
        core_range=$(seq -s ',' $start_core $end_core)
        for core in $(echo $core_range | tr ',' ' '); do
            lc_core="-s ${core} -e ${core}"
            lc_cmds="${lc_core} ${cmd_pid} ${cmd_tid}"
            core_file=`echo topdown_core_${core}.txt`
            echo -e "Start to running core ${core} top-down"
            taskset $cpu_range ./perf-cpu-lc910.sh -D $lc_cmds -t 1 > $now_dir/result/$core_file &
        done
    else
        lc_cmds="${cmd_pid} ${cmd_tid}"
        
        taskset $cpu_range ./perf-cpu-lc910.sh -D $lc_cmds -t 1 > $now_dir/result/topdown_now.txt &
    fi
    wait
    clear
    echo "Succeed to create CPU TopDown, now start to running all system perf collects..."
    if [ "$component" == "ddrc" ]; then
        cd $ddrc_dir
        ./perf_ddrc_general.sh data "" "$cpu_range" &
        pid_ddrc=$!
        cd $now_dir
        wait $pid_ddrc
    elif [ "$component" == "l3" ]; then
        cd $l3_dir
        ./perf_l3_general.sh data "" "$cpu_range" "" &
        pid_l3=$!
        cd $now_dir
        wait $pid_l3 
    elif [ "$component" == "hha" ]; then
        cd $mata_dir
        ./perf_hha_general.sh data "" "$cpu_range" "" &
        pid_hha=$!
        cd $now_dir
        wait $pid_hha
    elif [ "$component" == "pa" ]; then
        cd $pa_dir
        ./perf_pa_general.sh data "" "$cpu_range" &
        pid_pa=$!
        cd $now_dir
        wait $pid_pa
    elif [ "$component" == "" ]; then
        cd $ddrc_dir
        ./perf_ddrc_general.sh data "" "$cpu_range" &
        pid_ddrc=$!
        cd $now_dir

        cd $l3_dir
        ./perf_l3_general.sh data "" "$cpu_range" "" &
        pid_l3=$!
        cd $now_dir

        cd $mata_dir
        ./perf_hha_general.sh data "" "$cpu_range" "" &
        pid_hha=$!
        cd $now_dir

        cd $pa_dir
        ./perf_pa_general.sh data "" "$cpu_range" &
        pid_pa=$!
        cd $now_dir

        wait $pid_ddrc
        wait $pid_l3 
        wait $pid_pa
        wait $pid_hha
    else
        echo "-C is not l3 or ddrc or pa or hha"
        Usage
        exit
    fi
    

    # 继续做trace_tag
    if [ "$tracetag_en"x != ""x ];then
        clear
        echo -e "Succeed! Now collecting tracetag data..."
        ./tracetag.sh "$tracetag_en"
    fi
    
fi


if [ "$mode" == "csv" ]; then
    echo "Start to running all csv generators"
    if [ "$component" == "ddrc" ]; then
        cd $ddrc_dir
        ./perf_ddrc_general.sh csv &
        pid_ddrc=$!
        cd $now_dir
        wait $pid_ddrc
    elif [ "$component" == "l3" ]; then
        cd $l3_dir
        ./perf_l3_general.sh csv &
        pid_l3=$!
        cd $now_dir
        wait $pid_l3 
    elif [ "$component" == "hha" ]; then
        cd $mata_dir
        ./perf_hha_general.sh csv &
        pid_hha=$!
        cd $now_dir
        wait $pid_hha
    elif [ "$component" == "pa" ]; then
        cd $pa_dir
        ./perf_pa_general.sh csv &
        pid_pa=$!
        cd $now_dir
        wait $pid_pa
    elif [ "$component" == "" ]; then
        cd $ddrc_dir
        ./perf_ddrc_general.sh csv &
        pid_ddrc=$!
        cd $now_dir

        cd $l3_dir
        ./perf_l3_general.sh csv &
        pid_l3=$!
        cd $now_dir

        cd $pa_dir
        ./perf_pa_general.sh csv &
        pid_pa=$!
        cd $now_dir

        cd $mata_dir
        ./perf_hha_general.sh csv &
        pid_hha=$!
        cd $now_dir

        wait $pid_ddrc
        wait $pid_l3
        wait $pid_pa
        wait $pid_hha
    else
        echo "-C is not l3 or ddrc or pa or hha"
        Usage
        exit
    fi

    # 等待任务1和任务2完成
     
    
fi

if [ "$mode" == "tma" ]; then
    echo "Start to running all top-down generators"
    if [ "$component" == "ddrc" ]; then
        echo "Start to run ddrc top-down"
        {
        cd $ddrc_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
    elif [ "$component" == "l3" ]; then
        echo "Start to run l3 top-down"
        {
        cd $l3_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
    elif [ "$component" == "hha" ]; then
        echo "Start to run hha top-down"
        {
        cd $mata_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
    elif [ "$component" == "pa" ]; then
        echo "Start to run pa top-down"
        {
        cd $pa_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
    elif [ "$component" == "" ]; then
        echo "Start to run ddrc top-down"
        {
        cd $ddrc_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
        echo "Start to run l3 top-down"
        {
        cd $l3_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
        echo "Start to run pa top-down"
        {
        cd $pa_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
        echo "Start to run hha top-down"
        {
        cd $mata_dir
        rm -rf output.xlsx
        cp template.xlsx output.xlsx
        python create_top_down.py
        cd $now_dir
        } &
    else
        echo "-C is not l3 or ddrc or pa or hha"
        Usage
        exit
    fi

    wait
    timestamp=$(date +%d%H%M%S)
    if [ -f "$ddrc_dir/output.xlsx" ]; then
        mv -f "$ddrc_dir/output.xlsx" "$now_dir/result/ddrc_tma_$timestamp.xlsx"
    fi

    if [ -f "$l3_dir/output.xlsx" ]; then
        mv -f "$l3_dir/output.xlsx" "$now_dir/result/l3_tma_$timestamp.xlsx"
    fi

    if [ -f "$pa_dir/output.xlsx" ]; then
        mv -f "$pa_dir/output.xlsx" "$now_dir/result/pa_tma_$timestamp.xlsx"
    fi

    if [ -f "$mata_dir/output.xlsx" ]; then
        mv -f "$mata_dir/output.xlsx" "$now_dir/result/mata_tma_$timestamp.xlsx"
    fi
     
fi

echo -e "\n\nAll tasks are completed!"

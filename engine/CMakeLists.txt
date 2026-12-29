cmake_minimum_required(VERSION 3.16)
project(brownout_engine VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(BROWNOUT_BUILD_TESTS "Build Brownout C++ unit tests" ON)

find_package(Threads REQUIRED)
find_package(CURL REQUIRED)

add_library(brownout_core STATIC
    src/histogram.cpp
    src/pacing_scheduler.cpp
    src/safety_guard.cpp
)

target_include_directories(brownout_core
    PUBLIC
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(brownout_core
    PUBLIC
        Threads::Threads
)

if(WIN32)
    target_link_libraries(brownout_core PUBLIC ws2_32)
endif()

add_library(brownout_http STATIC
    src/http_worker.cpp
)

target_include_directories(brownout_http
    PUBLIC
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(brownout_http
    PUBLIC
        brownout_core
        CURL::libcurl
)

add_executable(brownout-engine
    src/main.cpp
)

target_link_libraries(brownout-engine
    PRIVATE
        brownout_http
)

foreach(target brownout_core brownout_http brownout-engine)
    if(MSVC)
        target_compile_options(${target} PRIVATE /W4)
    else()
        target_compile_options(${target} PRIVATE -Wall -Wextra -Wpedantic)
    endif()
endforeach()

if(BROWNOUT_BUILD_TESTS)
    enable_testing()

    add_executable(test_histogram tests/test_histogram.cpp)
    target_link_libraries(test_histogram PRIVATE brownout_core)
    if(MSVC)
        target_compile_options(test_histogram PRIVATE /W4)
    else()
        target_compile_options(test_histogram PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME histogram_tests COMMAND test_histogram)

    add_executable(test_safety_guard tests/test_safety_guard.cpp)
    target_link_libraries(test_safety_guard PRIVATE brownout_core)
    if(MSVC)
        target_compile_options(test_safety_guard PRIVATE /W4)
    else()
        target_compile_options(test_safety_guard PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME safety_guard_tests COMMAND test_safety_guard)

    add_executable(test_scheduler tests/test_scheduler.cpp)
    target_link_libraries(test_scheduler PRIVATE brownout_core)
    if(MSVC)
        target_compile_options(test_scheduler PRIVATE /W4)
    else()
        target_compile_options(test_scheduler PRIVATE -Wall -Wextra -Wpedantic)
    endif()
    add_test(NAME scheduler_tests COMMAND test_scheduler)
endif()

install(TARGETS brownout-engine RUNTIME DESTINATION bin)

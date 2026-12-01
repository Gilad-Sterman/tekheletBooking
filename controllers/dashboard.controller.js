const Tour = require('../models/tour.model');
const { startOfMonth, endOfMonth, subMonths, format } = require('date-fns');

/**
 * Get comprehensive dashboard statistics
 */
exports.getDashboardStatistics = async (req, res) => {
    try {
        const { dateRange = '6months', specificMonth = '', tourType = 'all', groupType = 'all', guide = 'all', language = 'all' } = req.query;
        
        // Calculate date filter - specificMonth overrides dateRange
        const dateFilter = specificMonth ? getMonthFilter(specificMonth) : getDateFilter(dateRange);
        
        // Build match criteria
        const matchCriteria = {
            ...(dateFilter && { date: dateFilter }),
            ...(tourType !== 'all' && getTourTypeFilter(tourType)),
            ...(language !== 'all' && { language }),
            ...(guide !== 'all' && { $or: [{ primaryGuide: guide }, { assignedGuides: guide }] })
        };

        // Add group type filter if specified
        const groupMatchCriteria = groupType !== 'all' ? { 'groups.type': groupType } : {};

        // Aggregate all statistics
        const [
            overviewStats,
            timeData,
            groupTypeStats,
            geographyStats,
            financialStats,
            engagementStats
        ] = await Promise.all([
            getOverviewStatistics(matchCriteria, groupMatchCriteria, specificMonth ? null : dateRange),
            getTimeBasedData(matchCriteria, groupMatchCriteria, dateRange),
            getGroupTypeDistribution(matchCriteria, groupMatchCriteria),
            getGeographicDistribution(matchCriteria, groupMatchCriteria),
            getFinancialStatistics(matchCriteria, groupMatchCriteria),
            getEngagementStatistics(matchCriteria, groupMatchCriteria)
        ]);

        res.json({
            overview: overviewStats,
            timeData,
            groupTypes: groupTypeStats,
            geography: geographyStats,
            financial: financialStats,
            engagement: engagementStats
        });
    } catch (error) {
        console.error('Error fetching dashboard statistics:', error);
        res.status(500).json({ message: 'Failed to fetch dashboard statistics' });
    }
};

/**
 * Get date filter based on range
 */
function getDateFilter(dateRange, isPrevious = false) {
    const now = new Date();
    const formatStr = 'yyyy-MM-dd';
    
    let months;
    switch (dateRange) {
        case '1month': months = 1; break;
        case '3months': months = 3; break;
        case '6months': months = 6; break;
        case '1year': months = 12; break;
        case 'all': return null;
        default: return null;
    }

    if (!isPrevious) {
        return { 
            $gte: format(subMonths(now, months), formatStr)
        };
    } else {
        return {
            $gte: format(subMonths(now, months * 2), formatStr),
            $lt: format(subMonths(now, months), formatStr)
        };
    }
}

/**
 * Get date filter for a specific month (YYYY-MM format)
 */
function getMonthFilter(yearMonth) {
    const [year, month] = yearMonth.split('-').map(Number);
    const start = `${yearMonth}-01`;
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;
    const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
    return { $gte: start, $lt: end };
}

/**
 * Get tour type filter
 */
function getTourTypeFilter(tourType) {
    switch (tourType) {
        case 'workshop':
            return { isWorkshop: true };
        case 'shiur':
            return { isShiur: true };
        case 'regular':
            return { isWorkshop: false, isShiur: false };
        default:
            return {};
    }
}

/**
 * Get overview statistics
 */
async function getOverviewStatistics(matchCriteria, groupMatchCriteria, dateRange) {
    const getStats = async (criteria) => {
        const pipeline = [
            { $match: criteria },
            ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
            {
                $group: {
                    _id: null,
                    totalTours: { $sum: 1 },
                    completedTours: {
                        $sum: {
                            $cond: [{ $lt: ['$date', format(new Date(), 'yyyy-MM-dd')] }, 1, 0]
                        }
                    },
                    totalGroups: { $sum: { $size: '$groups' } },
                    confirmedGroups: {
                        $sum: {
                            $size: {
                                $filter: {
                                    input: '$groups',
                                    cond: { $eq: ['$$this.status', 'Confirmed'] }
                                }
                            }
                        }
                    },
                    totalParticipants: {
                        $sum: {
                            $reduce: {
                                input: '$groups',
                                initialValue: 0,
                                in: {
                                    $add: [
                                        '$$value',
                                        { $add: [
                                            { $ifNull: ['$$this.counts.regular', 0] },
                                            { $ifNull: ['$$this.counts.seniorSoldier', 0] },
                                            { $ifNull: ['$$this.counts.child', 0] }
                                        ]}
                                    ]
                                }
                            }
                        }
                    },
                    // Tour fees are always NIS; donations carry their own currency.
                    // Legacy docs have no currency field — they were labeled "$", so USD.
                    totalRevenueNis: {
                        $sum: {
                            $reduce: {
                                input: '$groups',
                                initialValue: 0,
                                in: {
                                    $add: [
                                        '$$value',
                                        { $ifNull: ['$$this.booking.totalCost', 0] },
                                        {
                                            $cond: [
                                                { $eq: ['$$this.postVisit.donation.currency', 'NIS'] },
                                                { $ifNull: ['$$this.postVisit.donation.amount', 0] },
                                                0
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    },
                    totalRevenueUsd: {
                        $sum: {
                            $reduce: {
                                input: '$groups',
                                initialValue: 0,
                                in: {
                                    $add: [
                                        '$$value',
                                        {
                                            $cond: [
                                                { $eq: ['$$this.postVisit.donation.currency', 'NIS'] },
                                                0,
                                                { $ifNull: ['$$this.postVisit.donation.amount', 0] }
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            }
        ];

        const result = await Tour.aggregate(pipeline);
        return result[0] || {
            totalTours: 0,
            completedTours: 0,
            totalGroups: 0,
            confirmedGroups: 0,
            totalParticipants: 0,
            totalRevenueNis: 0,
            totalRevenueUsd: 0
        };
    };

    // Get current period stats
    const currentStats = await getStats(matchCriteria);

    // Calculate previous period match criteria
    const prevDateFilter = getDateFilter(dateRange, true);
    let previousStats = null;

    if (prevDateFilter) {
        const prevMatchCriteria = {
            ...matchCriteria,
            date: prevDateFilter
        };
        previousStats = await getStats(prevMatchCriteria);
    }

    // Function to calculate % change
    const calculateTrend = (current, previous) => {
        if (!previous || previous === 0) return current > 0 ? 100 : 0;
        return Math.round(((current - previous) / previous) * 100);
    };

    // Calculate averages for current period
    currentStats.avgParticipantsPerTour = currentStats.totalTours > 0 
        ? Math.round(currentStats.totalParticipants / currentStats.totalTours) 
        : 0;
    currentStats.avgRevenuePerTour = currentStats.totalTours > 0 
        ? Math.round(currentStats.totalRevenueNis / currentStats.totalTours) 
        : 0;

    // Calculate actual trends
    if (previousStats) {
        currentStats.toursTrend = calculateTrend(currentStats.totalTours, previousStats.totalTours);
        currentStats.groupsTrend = calculateTrend(currentStats.totalGroups, previousStats.totalGroups);
        currentStats.participantsTrend = calculateTrend(currentStats.totalParticipants, previousStats.totalParticipants);
        currentStats.revenueTrend = calculateTrend(currentStats.totalRevenueNis, previousStats.totalRevenueNis);
    } else {
        currentStats.toursTrend = 0;
        currentStats.groupsTrend = 0;
        currentStats.participantsTrend = 0;
        currentStats.revenueTrend = 0;
    }

    return currentStats;
}

/**
 * Get time-based data
 */
async function getTimeBasedData(matchCriteria, groupMatchCriteria, dateRange) {
    const months = dateRange === '1year' ? 12 : dateRange === '6months' ? 6 : 3;
    
    const pipeline = [
        { $match: matchCriteria },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                _id: { $substr: ['$date', 0, 7] }, // Group by YYYY-MM
                tours: { $sum: 1 },
                participants: {
                    $sum: {
                        $reduce: {
                            input: '$groups',
                            initialValue: 0,
                            in: {
                                $add: [
                                    '$$value',
                                    { $add: [
                                        { $ifNull: ['$$this.counts.regular', 0] },
                                        { $ifNull: ['$$this.counts.seniorSoldier', 0] },
                                        { $ifNull: ['$$this.counts.child', 0] }
                                    ]}
                                ]
                            }
                        }
                    }
                }
            }
        },
        { $sort: { _id: 1 } },
        { $limit: months }
    ];

    const result = await Tour.aggregate(pipeline);
    
    return result.map(item => ({
        month: item._id,
        tours: item.tours,
        participants: item.participants
    }));
}

/**
 * Get group type distribution
 */
async function getGroupTypeDistribution(matchCriteria, groupMatchCriteria) {
    const pipeline = [
        { $match: matchCriteria },
        { $unwind: '$groups' },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                _id: '$groups.type',
                value: { $sum: 1 }
            }
        },
        { $sort: { value: -1 } }
    ];

    const result = await Tour.aggregate(pipeline);
    
    return result.map(item => ({
        name: item._id || 'Unknown',
        value: item.value
    }));
}

/**
 * Get geographic distribution
 */
async function getGeographicDistribution(matchCriteria, groupMatchCriteria) {
    const pipeline = [
        { $match: matchCriteria },
        { $unwind: '$groups' },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                _id: '$groups.location.country',
                count: { $sum: 1 }
            }
        },
        { $sort: { count: -1 } },
        { $limit: 10 }
    ];

    const result = await Tour.aggregate(pipeline);
    
    return result.map(item => ({
        country: item._id || 'Unknown',
        count: item.count
    }));
}

/**
 * Get financial statistics
 */
async function getFinancialStatistics(matchCriteria, groupMatchCriteria) {
    const paymentStatusPipeline = [
        { $match: matchCriteria },
        { $unwind: '$groups' },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                // Legacy docs predate booking.paymentStatus — fall back to the
                // old prepaid boolean so they still chart correctly.
                _id: { $ifNull: ['$groups.booking.paymentStatus', { $cond: ['$groups.booking.prepaid', 'Prepaid', 'Unpaid'] }] },
                value: { $sum: 1 }
            }
        }
    ];

    const revenueBreakdownPipeline = [
        { $match: matchCriteria },
        { $unwind: '$groups' },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                _id: null,
                tourFees: { $sum: '$groups.booking.totalCost' },
                donationsNis: {
                    $sum: {
                        $cond: [
                            { $eq: ['$groups.postVisit.donation.currency', 'NIS'] },
                            { $ifNull: ['$groups.postVisit.donation.amount', 0] },
                            0
                        ]
                    }
                },
                donationsUsd: {
                    $sum: {
                        $cond: [
                            { $eq: ['$groups.postVisit.donation.currency', 'NIS'] },
                            0,
                            { $ifNull: ['$groups.postVisit.donation.amount', 0] }
                        ]
                    }
                }
            }
        }
    ];

    const [paymentStatusResult, revenueResult] = await Promise.all([
        Tour.aggregate(paymentStatusPipeline),
        Tour.aggregate(revenueBreakdownPipeline)
    ]);

    const paymentStatus = paymentStatusResult.map(item => ({
        name: item._id || 'Unknown',
        value: item.value
    }));

    const revenue = revenueResult[0] || { tourFees: 0, donationsNis: 0, donationsUsd: 0 };
    const revenueBreakdown = [
        { category: 'Tour Fees', amount: revenue.tourFees },
        { category: 'Donations ₪', amount: revenue.donationsNis },
        { category: 'Donations $', amount: revenue.donationsUsd }
    ];

    return {
        paymentStatus,
        revenueBreakdown
    };
}

/**
 * Get engagement statistics
 */
async function getEngagementStatistics(matchCriteria, groupMatchCriteria) {
    const pipeline = [
        { $match: matchCriteria },
        { $unwind: '$groups' },
        ...(Object.keys(groupMatchCriteria).length > 0 ? [{ $match: groupMatchCriteria }] : []),
        {
            $group: {
                _id: null,
                totalGroups: { $sum: 1 },
                storeVisits: {
                    $sum: { $cond: [{ $eq: ['$groups.engagement.storeVisit', true] }, 1, 0] }
                },
                tekheletPurchases: {
                    $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$groups.engagement.tekheletItems', []] } }, 0] }, 1, 0] }
                },
                otherPurchases: {
                    $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$groups.engagement.otherItems', []] } }, 0] }, 1, 0] }
                },
                reviewsReceived: {
                    $sum: { $cond: [{ $eq: ['$groups.postVisit.reviewReceived', true] }, 1, 0] }
                },
                newsletterOptins: {
                    $sum: { $cond: [{ $eq: ['$groups.postVisit.newsletterOptIn', true] }, 1, 0] }
                },
                ambassadors: {
                    $sum: { $cond: [{ $eq: ['$groups.postVisit.ambassador', true] }, 1, 0] }
                }
            }
        }
    ];

    const result = await Tour.aggregate(pipeline);
    const stats = result[0] || {
        totalGroups: 0,
        storeVisits: 0,
        tekheletPurchases: 0,
        otherPurchases: 0,
        reviewsReceived: 0,
        newsletterOptins: 0,
        ambassadors: 0
    };

    // Calculate percentages
    const total = stats.totalGroups || 1; // Avoid division by zero
    
    return {
        storeVisitRate: Math.round((stats.storeVisits / total) * 100),
        tekheletPurchaseRate: Math.round((stats.tekheletPurchases / total) * 100),
        otherPurchaseRate: Math.round((stats.otherPurchases / total) * 100),
        reviewCompletionRate: Math.round((stats.reviewsReceived / total) * 100),
        newsletterOptinRate: Math.round((stats.newsletterOptins / total) * 100),
        ambassadorRate: Math.round((stats.ambassadors / total) * 100)
    };
}
